"""
Unit tests for tools/city/check_streets_for_imagery.py.

Covers the pure helpers (bounding box, vertex interpolation, response parsers, capture-date parsing, Mapillary
pano ranking, the coverage rule), the retry/fetch and per-street worker (including imagery-age capture), the
checkpoint/output persistence (no-imagery list + imagery summary), and the `main` scan end-to-end with the HTTP layer
mocked (happy path, no-imagery flagging, resume, fail-soft + retry, and interrupt). See test/python/README.md.
"""

import base64
import json
import math
import os
from datetime import datetime, timezone

import pandas as pd
import pytest
import requests
from geopy import Point as GeoPoint
from geopy.distance import geodesic
from shapely import wkb
from shapely.geometry import LineString

import check_streets_for_imagery as cs

_LINE_60 = LineString([(-122.300, 47.60), (-122.299, 47.60)])
_LINE_61 = LineString([(-122.310, 47.61), (-122.309, 47.61)])

# A point the Mapillary fixtures sit on, and a timestamp to age them against. 1626307200000 is 2021-07-15T00:00:00Z
# exactly, so a seconds-vs-ms mixup or a local-timezone conversion both produce a different date.
_LAT, _LNG = 47.60, -122.300
_JUL_2021_MS = 1626307200000
_JUN_2019_MS = 1560000000000
_NOW_MS = 1725000000000  # 2024-08-30T06:40:00Z, comfortably after both.


def _lat_north_of_origin(meters, lat=_LAT, lng=_LNG):
    """The latitude `meters` due north of (lat, lng), for placing a fixture at a known distance from it."""
    return geodesic(meters=meters).destination(GeoPoint(lat, lng), bearing=0).latitude


def _gsv_pano_north_of_query(url, meters=0):
    """A GSV OK response whose pano sits `meters` due north of the point the metadata `url` queried."""
    lat, lng = (float(v) for v in url.split('&location=')[1].split('&')[0].split(','))
    pano = geodesic(meters=meters).destination(GeoPoint(lat, lng), bearing=0)
    return {'status': 'OK', 'date': '2021-07-15', 'location': {'lat': pano.latitude, 'lng': pano.longitude}}


def _image(captured_at=_JUL_2021_MS, lat=_LAT, lng=_LNG, width=8192, image_id=1, **extra):
    """A Mapillary `data` entry carrying every field score_pano ranks on. Override one field to isolate a term."""
    return {'id': image_id, 'captured_at': captured_at, 'width': width,
            'geometry': {'type': 'Point', 'coordinates': [lng, lat]}, **extra}


# --------------------------------------------------------------------------------------------------------------------
# create_bounding_box / redistribute_vertices
# --------------------------------------------------------------------------------------------------------------------


def test_create_bounding_box_is_ordered_and_radius_scales():
    west, south, east, north = cs.create_bounding_box(47.6, -122.3, 0.025)
    assert west < east
    assert south < north
    # radius_km is in kilometers, so a 25 km box is ~1000x wider than a 25 m (0.025 km) box.
    small_width = east - west
    large = cs.create_bounding_box(47.6, -122.3, 25)
    assert (large[2] - large[0]) > small_width * 100


def test_redistribute_vertices_short_line_keeps_endpoints():
    assert len(cs.redistribute_vertices(LineString([(0, 0), (0, cs.DISTANCE / 2)])).coords) >= 2


def test_redistribute_vertices_long_line_adds_points_every_distance():
    # length / DISTANCE = 10 segments -> 11 vertices.
    assert len(cs.redistribute_vertices(LineString([(0, 0), (0, cs.DISTANCE * 10)])).coords) == 11


# --------------------------------------------------------------------------------------------------------------------
# response parsers + capture-date parsing
# --------------------------------------------------------------------------------------------------------------------


def test_gsv_has_imagery():
    assert cs.gsv_has_imagery({'status': 'OK', 'location': {'lat': 47.6, 'lng': -122.3}}) is True
    assert cs.gsv_has_imagery({'status': 'ZERO_RESULTS'}) is False
    assert cs.gsv_has_imagery({'status': 'NOT_FOUND'}) is False


@pytest.mark.parametrize('status', ['OVER_QUERY_LIMIT', 'REQUEST_DENIED', 'INVALID_REQUEST', 'UNKNOWN_ERROR'])
def test_gsv_quota_and_key_statuses_are_errors_not_imagery(status):
    # Google returns these with HTTP 200; reading them as "not ZERO_RESULTS" reported 100% coverage on a bad key.
    with pytest.raises(cs.ImageryApiError, match=status):
        cs.gsv_has_imagery({'status': status})


def test_process_street_fails_rather_than_covers_on_a_gsv_quota_status():
    result = _run_process(_LINE_60, 'GSV', lambda url: {'status': 'REQUEST_DENIED'})
    assert result.outcome == cs.FAILED


def test_mapillary_has_imagery_data_presence():
    assert cs.mapillary_has_imagery({'data': [{'id': 1}]}) is True
    assert cs.mapillary_has_imagery({'data': []}) is False


def test_mapillary_has_imagery_error_code_100_means_plenty():
    assert cs.mapillary_has_imagery({'error': {'code': 100, 'message': 'too many'}}) is True


def test_mapillary_has_imagery_other_error_raises():
    with pytest.raises(cs.ImageryApiError):
        cs.mapillary_has_imagery({'error': {'code': 400, 'message': 'bad request'}})


# A point the Panoramax fixtures sit on (Bayonne), and two capture instants as STAC writes them. _NOW_ISO is _NOW_MS.
_PNX_LAT, _PNX_LNG = 43.49, -1.47
_JUN_2019_ISO = '2019-06-08T00:00:00+00:00'
_NOW_ISO = '2024-08-30T06:40:00+00:00'


def _pnx_feature(picture_id, datetime, lat=_PNX_LAT, lng=_PNX_LNG, width=None):
    """A Panoramax STAC item. ``datetime=None`` omits the key; ``width`` adds the sensor block the viewer reads."""
    properties = {} if datetime is None else {'datetime': datetime}
    if width is not None:
        properties['pers:interior_orientation'] = {'sensor_array_dimensions': [width, width // 2]}
    return {'id': picture_id, 'geometry': {'type': 'Point', 'coordinates': [lng, lat]}, 'properties': properties}


def _image_near(url, meters=0, **kwargs):
    """A Mapillary image `meters` due north of the centre of the box the search `url` asked about."""
    west, south, east, north = (float(v) for v in url.split('&bbox=')[1].split(','))
    pano = geodesic(meters=meters).destination(GeoPoint((south + north) / 2, (west + east) / 2), bearing=0)
    return _image(lat=pano.latitude, lng=pano.longitude, **kwargs)


def _pnx_feature_near(url, meters, picture_id, datetime, **kwargs):
    """A Panoramax item `meters` due north of the centre of the box the search `url` asked about."""
    west, south, east, north = (float(v) for v in url.split('&bbox=')[1].split(','))
    pano = geodesic(meters=meters).destination(GeoPoint((south + north) / 2, (west + east) / 2), bearing=0)
    return _pnx_feature(picture_id, datetime, lat=pano.latitude, lng=pano.longitude, **kwargs)


def test_panoramax_has_imagery_feature_presence():
    assert cs.panoramax_has_imagery({'features': [_pnx_feature('a', '2026-08-11T15:02:33+00:00')]}) is True
    assert cs.panoramax_has_imagery({'features': []}) is False


def test_panoramax_has_imagery_error_body_raises():
    with pytest.raises(cs.ImageryApiError):
        cs.panoramax_has_imagery({'message': 'Invalid bbox parameter', 'status_code': 400})


_AUG_11_MS = 1786460553000.0  # 2026-08-11T15:02:33Z


@pytest.mark.parametrize('raw, expected', [
    ('2026-08-11T15:02:33+00:00', _AUG_11_MS),
    ('2026-08-11T15:02:33Z', _AUG_11_MS),
    ('2026-08-11T17:02:33+02:00', _AUG_11_MS),       # another offset, same instant
    ('2026-08-11T15:02:33', _AUG_11_MS),             # naive -> UTC, the zone STAC specifies
    ('2024-06-17T11:23:09.795417+00:00', pytest.approx(1718623389795.417)),
    ('2026-08-11', 1786406400000.0),                 # bare date -> midnight UTC
])
def test_parse_iso_instant_ms_reads_the_forms_stac_emits(raw, expected):
    assert cs.parse_iso_instant_ms(raw) == expected


@pytest.mark.parametrize('raw', ['garbage', '', None, 1626307200000, True])
def test_parse_iso_instant_ms_rejects_what_date_parse_would_make_nan(raw):
    assert cs.parse_iso_instant_ms(raw) is None


def _pnx_lat_north(meters):
    return _lat_north_of_origin(meters, _PNX_LAT, _PNX_LNG)


def _pnx_info(features, now_ms=_NOW_MS):
    """The ``PanoInfo`` for a box of Panoramax fixtures queried at the Panoramax origin."""
    return cs.panoramax_pano_info({'features': features}, _PNX_LAT, _PNX_LNG, now_ms)


def test_panoramax_pano_info_takes_the_viewers_pick_not_the_newest():
    # The failure this ranking exists to prevent (#5284): the brand-new but distant pano would set the street's recorded
    # date, and we would stop flagging the street while Explore kept showing the older, closer, sharper one.
    close_old = _pnx_feature('close_old', _JUN_2019_ISO, lat=_pnx_lat_north(3), width=8192)
    far_new = _pnx_feature('far_new', _NOW_ISO, lat=_pnx_lat_north(20))
    assert max(f['properties']['datetime'] for f in (close_old, far_new)) == _NOW_ISO  # newest is the other one
    info = _pnx_info([close_old, far_new])
    assert (info.has_imagery, info.capture_date) == (True, '2019-06-08')
    # The position describes the same picture as the date, or max_cross_track_m would mix two panos.
    assert (info.pano_lat, info.pano_lng) == pytest.approx((_pnx_lat_north(3), _PNX_LNG))


def test_panoramax_pano_info_records_the_utc_calendar_day():
    assert _pnx_info([_pnx_feature('a', '2026-08-12T01:00:00+02:00')]).capture_date == '2026-08-11'


def test_panoramax_pano_info_ages_an_undated_picture_as_unknown_date_age_years():
    # The viewer scores an undated picture as unknownDateAgeYears old rather than NaN, so it still competes: at the
    # same spot it beats a picture older than that and loses to a fresher one, whichever order the page lists them.
    years = cs.PANORAMAX_SCORING['unknownDateAgeYears']
    older_iso = datetime.fromtimestamp((_NOW_MS - (years + 1) * cs.MS_PER_YEAR) / 1000, tz=timezone.utc).isoformat()
    assert _pnx_info([_pnx_feature('older', older_iso), _pnx_feature('undated', None)]).capture_date is None
    assert _pnx_info([_pnx_feature('undated', None), _pnx_feature('new', _NOW_ISO)]).capture_date == '2024-08-30'


def test_panoramax_pano_info_undated_winner_still_positions_a_picture():
    info = _pnx_info([_pnx_feature('c', 'garbage')])
    assert (info.has_imagery, info.capture_date) == (True, None)
    assert (info.pano_lat, info.pano_lng) == (_PNX_LAT, _PNX_LNG)


@pytest.mark.parametrize('orientation', [None, {'sensor_array_dimensions': [None, None]}])
def test_panoramax_pano_info_scores_a_missing_width_as_zero_not_unscorable(orientation):
    # Phone and GoPro captures often carry no sensor block; the viewer's `?.[0] || 0` keeps them as candidates, so a
    # sized picture a metre away beats an unsized one at the point, and the unsized one alone is still a pick.
    unsized = _pnx_feature('unsized', _NOW_ISO)
    if orientation is not None:
        unsized['properties']['pers:interior_orientation'] = orientation
    sized = _pnx_feature('sized', _NOW_ISO, lat=_pnx_lat_north(1), width=12288)
    assert _pnx_info([unsized, sized]).pano_lat == pytest.approx(_pnx_lat_north(1))
    assert _pnx_info([unsized]).pano_lat == _PNX_LAT


def test_panoramax_pano_info_without_a_placeable_picture():
    assert cs.panoramax_pano_info({'features': []}, _PNX_LAT, _PNX_LNG) == cs.PanoInfo(False, None)
    unplaceable = {'features': [{'id': 'x', 'properties': {'datetime': _NOW_ISO}}]}
    assert cs.panoramax_pano_info(unplaceable, _PNX_LAT, _PNX_LNG) == cs.PanoInfo(True, None)


def test_panoramax_pano_info_defaults_to_the_current_time():
    # With one candidate the recency term can't change the winner, so an unpinned "now" is still deterministic.
    info = cs.panoramax_pano_info({'features': [_pnx_feature('a', _JUN_2019_ISO)]}, _PNX_LAT, _PNX_LNG)
    assert info.capture_date == '2019-06-08'


def test_panoramax_pano_info_error_body_raises():
    with pytest.raises(cs.ImageryApiError):
        cs.panoramax_pano_info({'message': 'Invalid bbox parameter', 'status_code': 400}, _PNX_LAT, _PNX_LNG)


@pytest.mark.parametrize('raw, expected', [
    ('2019-06-15', '2019-06-15'),   # full date
    ('2019-06', '2019-06-01'),      # year-month -> 1st of month
    ('2019', '2019-01-01'),         # year only -> Jan 1
    (None, None),
    ('', None),
    ('not-a-date', None),
])
def test_standardize_capture_date(raw, expected):
    assert cs.standardize_capture_date(raw) == expected


def test_standardize_capture_date_handles_nan():
    assert cs.standardize_capture_date(float('nan')) is None


def test_gsv_capture_date():
    assert cs.gsv_capture_date({'status': 'OK', 'date': '2020-03'}) == '2020-03-01'
    assert cs.gsv_capture_date({'status': 'ZERO_RESULTS'}) is None  # no 'date' field
    assert cs.gsv_capture_date({'status': 'OK'}) is None            # imagery but no date


# --------------------------------------------------------------------------------------------------------------------
# Mapillary pano ranking (score_pano / best_pano / mapillary_pano_info)
# --------------------------------------------------------------------------------------------------------------------


def test_pano_scoring_config_holds_four_weights_summing_to_one():
    # The docstrings promise a score in [0, 1], and the JS port relies on the same four names.
    weights = {key: value for key, value in cs.PANO_SCORING.items() if key.endswith('Weight')}
    assert set(weights) == {'distanceWeight', 'resolutionWeight', 'recencyWeight', 'sequenceWeight'}
    assert sum(weights.values()) == pytest.approx(1.0)


def test_pano_scoring_config_matches_the_values_the_viewers_document():
    # Pin the numbers, not just their shape: the viewers' own comments quote these decay curves ("10m -> 0.37",
    # "3yr -> 0.55"), and the whole point of the shared file is that a change here is a change to Explore.
    assert cs.PANO_SCORING['distanceWeight'] == 0.45
    assert cs.PANO_SCORING['resolutionWeight'] == 0.25
    assert cs.PANO_SCORING['recencyWeight'] == 0.25
    assert cs.PANO_SCORING['sequenceWeight'] == 0.05
    assert cs.PANO_SCORING['distanceDecayMeters'] == 10
    assert cs.PANO_SCORING['recencyDecayYears'] == 5
    assert cs.PANO_SCORING['maxImageWidthPx'] == 16384


def test_pano_scoring_loader_merges_the_providers_own_parameters():
    # Panoramax's fleet caps lower than Mapillary's; everything else is shared, so the merge must keep both halves.
    panoramax = cs._load_pano_scoring('panoramax')
    assert panoramax['maxImageWidthPx'] == 12288
    assert panoramax['unknownDateAgeYears'] == 3
    assert panoramax['distanceWeight'] == cs.PANO_SCORING['distanceWeight']
    assert cs.PANORAMAX_SCORING == panoramax


def test_pano_scoring_loader_names_the_key_a_malformed_file_is_missing(tmp_path, monkeypatch):
    # A typo must fail once at import rather than as a KeyError from a worker thread mid-scan, and must say which key.
    conf = tmp_path / 'conf'
    conf.mkdir()
    (conf / 'pano-scoring.json').write_text(json.dumps(
        {'distanceWeight': 0.45, 'providers': {'mapillary': {'maxImageWidthPx': 16384}}}))
    monkeypatch.setattr(cs, 'REPO_ROOT', str(tmp_path))
    with pytest.raises(KeyError, match='recencyDecayYears'):
        cs._load_pano_scoring()


def test_score_pano_is_the_weighted_sum_of_its_terms():
    # A pano at the cap width, captured "now", 10 m from the sampled point: resolution and recency both score 1, so
    # only the distance term is interesting. The sequence term is absent offline, hence the missing sequenceWeight.
    scoring = cs.PANO_SCORING
    image = _image(lat=_lat_north_of_origin(10), width=scoring['maxImageWidthPx'], captured_at=_NOW_MS)
    expected = (scoring['distanceWeight'] * math.exp(-10 / scoring['distanceDecayMeters'])
                + scoring['resolutionWeight']
                + scoring['recencyWeight'])
    assert cs.score_pano(image, _LAT, _LNG, _NOW_MS) == pytest.approx(expected, rel=1e-3)


def test_score_pano_caps_resolution_at_the_max_width():
    at_cap = _image(width=cs.PANO_SCORING['maxImageWidthPx'])
    over_cap = _image(width=cs.PANO_SCORING['maxImageWidthPx'] * 4)
    assert cs.score_pano(over_cap, _LAT, _LNG, _NOW_MS) == pytest.approx(cs.score_pano(at_cap, _LAT, _LNG, _NOW_MS))


def test_score_pano_missing_width_costs_the_whole_resolution_term():
    sized = _image(width=cs.PANO_SCORING['maxImageWidthPx'])
    unsized = _image()
    del unsized['width']
    lost = cs.score_pano(sized, _LAT, _LNG, _NOW_MS) - cs.score_pano(unsized, _LAT, _LNG, _NOW_MS)
    assert lost == pytest.approx(cs.PANO_SCORING['resolutionWeight'])


def test_score_pano_prefers_computed_geometry_over_raw_geometry():
    refined = _image(lat=_lat_north_of_origin(25),
                     computed_geometry={'type': 'Point', 'coordinates': [_LNG, _lat_north_of_origin(1)]})
    raw_only = _image(lat=_lat_north_of_origin(25))
    assert cs.score_pano(refined, _LAT, _LNG, _NOW_MS) > cs.score_pano(raw_only, _LAT, _LNG, _NOW_MS)


@pytest.mark.parametrize('captured_at', [None, '2021-07-15', True, float('nan')])
def test_score_pano_drops_an_image_whose_timestamp_is_not_a_number(captured_at):
    # fields=captured_at returns the key present-and-null when Mapillary has no timestamp, so this is a live path:
    # before the guard covered the value as well as the key, one such image aborted the whole scan with a TypeError.
    image = _image()
    image['captured_at'] = captured_at
    score = cs.score_pano(image, _LAT, _LNG, _NOW_MS)
    assert score is None or math.isnan(score)


def test_score_pano_ignores_an_altitude_in_the_position():
    # GeoJSON positions may carry a third ordinate; the viewer's turf.point drops it, and unpacking it used to raise.
    flat = _image()
    with_altitude = _image()
    with_altitude['geometry'] = {'type': 'Point', 'coordinates': [*flat['geometry']['coordinates'], 55.0]}
    assert cs.score_pano(with_altitude, _LAT, _LNG, _NOW_MS) == pytest.approx(cs.score_pano(flat, _LAT, _LNG, _NOW_MS))


def test_score_pano_unscorable_image_returns_none():
    assert cs.score_pano({'id': 1, 'captured_at': _JUL_2021_MS}, _LAT, _LNG, _NOW_MS) is None  # no coordinates
    undated = _image()
    del undated['captured_at']
    assert cs.score_pano(undated, _LAT, _LNG, _NOW_MS) is None


def test_best_pano_returns_the_highest_scorer():
    close = _image(image_id='close', lat=_lat_north_of_origin(2))
    far = _image(image_id='far', lat=_lat_north_of_origin(24))
    assert cs.best_pano({'data': [far, close]}, _LAT, _LNG, _NOW_MS)['id'] == 'close'


def test_best_pano_none_when_nothing_is_scorable():
    assert cs.best_pano({'data': []}, _LAT, _LNG, _NOW_MS) is None
    assert cs.best_pano({'error': {'code': 100, 'message': 'too many'}}, _LAT, _LNG, _NOW_MS) is None


def test_mapillary_pano_info_takes_the_viewers_pick_not_the_newest():
    # The failure this ranking exists to prevent (#4411): the brand-new but distant, low-res pano would set the
    # street's recorded date, and we would stop flagging the street while Explore kept showing the older one.
    close_old = _image(image_id='close_old', captured_at=_JUN_2019_MS, lat=_lat_north_of_origin(3), width=8192)
    far_new = _image(image_id='far_new', captured_at=_NOW_MS, lat=_lat_north_of_origin(20), width=2048)
    response = {'data': [close_old, far_new]}
    assert max(image['captured_at'] for image in response['data']) == _NOW_MS  # newest really is the other one
    assert cs.mapillary_pano_info(response, _LAT, _LNG, _NOW_MS).capture_date == '2019-06-08'


def test_mapillary_pano_info_converts_epoch_milliseconds_in_utc():
    # captured_at is a Unix epoch timestamp in **milliseconds**, UTC. _JUL_2021_MS is 2021-07-15T00:00:00Z exactly, so
    # a seconds-vs-ms mixup or a local-timezone conversion would both produce a different date.
    assert cs.mapillary_pano_info({'data': [_image()]}, _LAT, _LNG, _NOW_MS).capture_date == '2021-07-15'


def test_mapillary_pano_info_defaults_to_the_current_time():
    # With one candidate the recency term can't change the winner, so an unpinned "now" is still deterministic.
    assert cs.mapillary_pano_info({'data': [_image()]}, _LAT, _LNG).capture_date == '2021-07-15'


def test_mapillary_pano_info_no_scorable_images():
    # Presence still comes from mapillary_has_imagery, so "too many images" counts as imagery with no date.
    assert cs.mapillary_pano_info({'data': []}, _LAT, _LNG) == cs.PanoInfo(False, None)
    assert cs.mapillary_pano_info({'data': [{'id': 1}]}, _LAT, _LNG) == cs.PanoInfo(True, None)  # nothing to rank
    assert cs.mapillary_pano_info({'error': {'code': 100, 'message': 'too many'}}, _LAT, _LNG) == cs.PanoInfo(True,
                                                                                                             None)


def test_mapillary_pano_info_reports_the_winners_position():
    info = cs.mapillary_pano_info({'data': [_image(lat=_lat_north_of_origin(4))]}, _LAT, _LNG, _NOW_MS)
    assert (info.pano_lat, info.pano_lng) == pytest.approx((_lat_north_of_origin(4), _LNG))


def test_mapillary_pano_info_position_prefers_computed_geometry():
    refined = _image(lat=_lat_north_of_origin(20),
                     computed_geometry={'type': 'Point', 'coordinates': [_LNG, _lat_north_of_origin(2)]})
    info = cs.mapillary_pano_info({'data': [refined]}, _LAT, _LNG, _NOW_MS)
    assert info.pano_lat == pytest.approx(_lat_north_of_origin(2))


def test_mapillary_pano_info_accepts_a_position_with_an_altitude():
    # score_pano accepts [lng, lat, alt]; unpacking it as a pair here raised and aborted the whole scan.
    image = _image(computed_geometry={'type': 'Point', 'coordinates': [_LNG, _LAT, 12.3]})
    info = cs.mapillary_pano_info({'data': [image]}, _LAT, _LNG, _NOW_MS)
    assert (info.pano_lat, info.pano_lng) == (_LAT, _LNG)


def _drifted(raw_m, computed_m):
    """An image whose raw fix sits `raw_m` and whose SfM position sits `computed_m` north of _LINE_60 (#6055)."""
    return _image(lat=_lat_north_of_origin(raw_m),
                  computed_geometry={'type': 'Point', 'coordinates': [_LNG, _lat_north_of_origin(computed_m)]})


def test_score_pano_judges_an_image_at_its_sfm_position_even_where_its_gps_fix_is_nearer():
    # Juneau: a GPS fix lagging along the street lands on the point while the walk would stand 40 m further on. Ranked
    # by the nearer of the two, it beat panos at the point and the scan left gaps (#6055), as the viewer did.
    at_its_sfm_position = _image(lat=_lat_north_of_origin(40))
    assert cs.score_pano(_drifted(0, 40), _LAT, _LNG, _NOW_MS) == pytest.approx(
        cs.score_pano(at_its_sfm_position, _LAT, _LNG, _NOW_MS))


def test_walk_position_keeps_the_sfm_position_while_it_is_on_the_street():
    # Also the urban-canyon case: a GPS fix bounced 30 m out, the SfM position on the street.
    assert cs.walk_position(_drifted(30, 2), _LINE_60)[0] == pytest.approx(_lat_north_of_origin(2))


def test_walk_position_keeps_the_sfm_position_while_it_is_on_the_street_even_with_the_gps_fix_nearer_it():
    assert cs.walk_position(_drifted(2, 20), _LINE_60)[0] == pytest.approx(_lat_north_of_origin(20))


def test_walk_position_falls_back_to_the_raw_fix_when_only_it_is_on_the_street():
    assert cs.walk_position(_drifted(1, 45), _LINE_60)[0] == pytest.approx(_lat_north_of_origin(1))


def test_walk_position_keeps_the_sfm_position_when_neither_is_on_the_street():
    assert cs.walk_position(_drifted(30, 45), _LINE_60)[0] == pytest.approx(_lat_north_of_origin(45))


def test_walk_position_keeps_the_sfm_position_without_a_street_or_a_second_position():
    assert cs.walk_position(_drifted(1, 45), None)[0] == pytest.approx(_lat_north_of_origin(45))
    computed_only = {'computed_geometry': {'type': 'Point', 'coordinates': [_LNG, _lat_north_of_origin(45)]}}
    assert cs.walk_position(computed_only, _LINE_60)[0] == pytest.approx(_lat_north_of_origin(45))
    raw_only = _image(lat=_lat_north_of_origin(45))
    assert cs.walk_position(raw_only, _LINE_60) == pytest.approx((_lat_north_of_origin(45), _LNG))


def test_mapillary_pano_info_reports_where_the_walk_would_stand():
    info = cs.mapillary_pano_info({'data': [_drifted(1, 45)]}, _LAT, _LNG, _NOW_MS, street_geom=_LINE_60)
    assert info.pano_lat == pytest.approx(_lat_north_of_origin(1))


def _street_397_scan(with_raw_fix, points, cross_track_limit_m=None):
    """
    Scans Rio Linda's street 397 against the Mapillary imagery Graph returned around it on 2026-12-06 (#6055), the
    fixture Explore's walk of the same street reads (test/js/exploreWalkStreet397.test.js). Graph's box filters on each
    image's GPS fix. Without the fix, every image is shown with its SfM position for both, which is all the scan read
    before #6055.
    """
    with open(os.path.join(cs.REPO_ROOT, 'test/js/fixtures/rioLindaStreet397Mapillary.json')) as f:
        fixture = json.load(f)

    def fetch(url):
        west, south, east, north = (float(v) for v in url.split('&bbox=')[1].split(','))
        return {'data': [
            {'id': image['id'], 'captured_at': image['captured_at'], 'width': 8192, 'sequence': image['sequence'],
             'geometry': {'type': 'Point', 'coordinates': image['geometry' if with_raw_fix else 'computed_geometry']},
             'computed_geometry': {'type': 'Point', 'coordinates': image['computed_geometry']}}
            for image in fixture['images']
            if west <= image['geometry'][0] <= east and south <= image['geometry'][1] <= north]}

    return cs.process_street(_street(LineString(fixture['street']), street_edge_id=397), 'Mapillary', fetch, None,
                             'mapillary', cross_track_limit_m=cross_track_limit_m, points=points)


def test_street_397_is_scanned_where_explore_walks_it():
    # The scan reads a street's panos where Explore's walk stands on them, so the two agree on it. Before #6055 it
    # measured the bowed sequence where its SfM positions lie, up to 50 m off the street, while it was walked there.
    before_points, after_points = [], []
    before = _street_397_scan(False, before_points)
    after = _street_397_scan(True, after_points)

    assert after.outcome == cs.HAS_IMAGERY
    assert after.max_cross_track_m < cs.ON_STREET_MAX_DISTANCE_M
    assert all(point.counted for point in after_points)
    assert before.max_cross_track_m > 40


def test_street_397_as_once_walked_is_a_street_the_scan_retires():
    # At their SfM positions alone the bowed panos sit past Explore's on-street bound: a street Explore can't finish,
    # so the scan must retire it (#6096). Read where the walk stands (#6055), it stays open.
    limit = cs.ON_STREET_MAX_DISTANCE_M
    assert _street_397_scan(False, [], limit).outcome == cs.NO_IMAGERY
    assert _street_397_scan(True, [], limit).outcome == cs.HAS_IMAGERY


# --------------------------------------------------------------------------------------------------------------------
# cross_track_m — how far off the street the chosen pano sits
# --------------------------------------------------------------------------------------------------------------------

def test_cross_track_m_measures_distance_to_the_centerline():
    # _LINE_60 runs due east along lat 47.60, so a pano 8 m north of a point on it is 8 m off the centerline.
    offset = cs.cross_track_m(_LINE_60, _lat_north_of_origin(8), -122.2995)
    assert offset == pytest.approx(8, abs=0.1)


def test_cross_track_m_is_zero_on_the_centerline():
    assert cs.cross_track_m(_LINE_60, 47.60, -122.2995) == pytest.approx(0, abs=0.1)


def test_cross_track_m_measures_past_the_end_of_the_street_from_its_endpoint():
    # A pano beyond the street's end has no perpendicular foot on it, so the nearest point is the endpoint itself.
    beyond = cs.cross_track_m(_LINE_60, 47.60, -122.2985)  # 0.0005 deg lon past the eastern end, ~37.5 m at 47.6N
    assert beyond == pytest.approx(37.5, abs=1)


def test_cross_track_m_without_a_pano_is_none():
    assert cs.cross_track_m(_LINE_60, None, None) is None
    assert cs.cross_track_m(_LINE_60, 47.60, None) is None


def test_pano_info():
    gsv = {'status': 'OK', 'date': '2019', 'location': {'lat': 47.61, 'lng': -122.31}}
    assert cs._pano_info('GSV', gsv, _LAT, _LNG) == cs.PanoInfo(True, '2019-01-01', 47.61, -122.31)
    assert cs._pano_info('GSV', {'status': 'ZERO_RESULTS'}, _LAT, _LNG) == cs.PanoInfo(False, None)
    assert cs._pano_info('Mapillary', {'data': [_image()]}, _LAT, _LNG) == cs.PanoInfo(True, '2021-07-15', _LAT, _LNG)
    assert cs._pano_info('Mapillary', {'data': [{'id': 1}]}, _LAT, _LNG) == cs.PanoInfo(True, None)


def test_within_search_radius_keeps_a_pano_inside_the_radius():
    info = cs.PanoInfo(True, '2021-07-15', _lat_north_of_origin(24), _LNG)
    assert cs.within_search_radius(info, _LAT, _LNG, 0.025) == info


def test_within_search_radius_drops_a_pano_google_returned_from_beyond_it():
    # #5114: a 25 m query answered with a photosphere in Syracuse, NY. Its date and position must not reach the street.
    info = cs.PanoInfo(True, '2014-05-01', 43.05, -76.15)
    assert cs.within_search_radius(info, _LAT, _LNG, 0.025) == cs.PanoInfo(False, None)
    just_past = cs.PanoInfo(True, '2021-07-15', _lat_north_of_origin(26), _LNG)
    assert cs.within_search_radius(just_past, _LAT, _LNG, 0.025).has_imagery is False


def test_within_search_radius_keeps_a_far_pano_that_sits_on_the_street():
    # Teaneck: a point-only check hid streets whose dropped pano was further *along* them. Imagery of this street is
    # imagery of this street, however far down it the capture gap put the nearest pano.
    street = LineString([(_LNG, _LAT), (_LNG + 0.001, _LAT)])  # ~75 m due east
    along = cs.PanoInfo(True, '2021-07-15', _LAT, _LNG + 0.0005)  # ~37.5 m down the street, on its centerline
    assert cs.within_search_radius(along, _LAT, _LNG, 0.025, street) == along
    beside = cs.PanoInfo(True, '2021-07-15', _lat_north_of_origin(40), _LNG + 0.0005)  # 40 m off it
    assert cs.within_search_radius(beside, _LAT, _LNG, 0.025, street).has_imagery is False


@pytest.mark.parametrize('info', [cs.PanoInfo(False, None), cs.PanoInfo(True, '2019-01-01'),
                                  cs.PanoInfo(True, None, 43.05, None)])
def test_within_search_radius_passes_through_what_it_cannot_check(info):
    assert cs.within_search_radius(info, _LAT, _LNG, 0.025) == info


def test_process_street_reuses_the_endpoint_answers_instead_of_requerying_them():
    # The walk starts and ends on the endpoints; asking again at the same radius costs requests and double-counts dates.
    urls = []

    def fetch(url):
        urls.append(url)
        return _gsv_pano_north_of_query(url)

    result = _run_process(_LINE_60, 'GSV', fetch)
    assert result.outcome == cs.HAS_IMAGERY
    assert len(urls) == len(set(urls))
    assert result.n_panos == len(urls)


def test_process_street_ignores_gsv_panos_from_beyond_the_radius():
    # Every point is "covered" by the same far-away photosphere, which is to say none of them are.
    far = {'status': 'OK', 'date': '2014-05-01', 'location': {'lat': 43.05, 'lng': -76.15}}
    result = _run_process(_LINE_60, 'GSV', lambda url: far)
    assert result.outcome == cs.NO_IMAGERY
    assert (result.newest_capture, result.max_cross_track_m) == (None, None)


# --------------------------------------------------------------------------------------------------------------------
# Infra3d: nearest-frame interpretation + token handling
# --------------------------------------------------------------------------------------------------------------------


def _frame(lat, lng, timestamp='2024-06-17T11:23:09.795417+00:00'):
    return {'latitude': lat, 'longitude': lng, 'timestamp': timestamp, 'type': 'cubemap'}


def test_infra3d_pano_info_nearest_within_radius():
    # ~11 m north of the point, inside the 15 m radius.
    response = {'value': [_frame(47.6001, -122.3)]}
    assert cs.infra3d_pano_info(response, 47.6, -122.3, 0.015) == cs.PanoInfo(True, '2024-06-17', 47.6001, -122.3)


def test_infra3d_pano_info_picks_the_nearest_of_several():
    response = {'value': [_frame(47.61, -122.3, '2020-01-01T00:00:00+00:00'), _frame(47.6001, -122.3)]}
    assert cs.infra3d_pano_info(response, 47.6, -122.3, 0.015) == cs.PanoInfo(True, '2024-06-17', 47.6001, -122.3)


def test_infra3d_pano_info_nearest_beyond_radius_is_no_imagery():
    # The endpoint has no distance cap, so a frame 1 km away still comes back; it must not count.
    response = {'value': [_frame(47.61, -122.3)]}
    assert cs.infra3d_pano_info(response, 47.6, -122.3, 0.015) == cs.PanoInfo(False, None)


def test_infra3d_pano_info_empty_value_is_no_imagery():
    assert cs.infra3d_pano_info({'value': []}, 47.6, -122.3, 0.015) == cs.PanoInfo(False, None)


def test_infra3d_pano_info_missing_timestamp_has_no_date():
    response = {'value': [{'latitude': 47.6, 'longitude': -122.3, 'timestamp': None}]}
    assert cs.infra3d_pano_info(response, 47.6, -122.3, 0.015) == cs.PanoInfo(True, None, 47.6, -122.3)


@pytest.mark.parametrize('response', [{'message': 'Unauthorized'}, {'value': 'nope'}, ['not', 'a', 'dict']])
def test_infra3d_pano_info_unexpected_response_raises(response):
    with pytest.raises(cs.ImageryApiError):
        cs.infra3d_pano_info(response, 47.6, -122.3, 0.015)


@pytest.mark.parametrize('frame', [
    {'longitude': -122.3, 'timestamp': 'x'},  # no latitude
    {'latitude': 'north', 'longitude': -122.3},  # non-numeric coordinate
    {'latitude': 47.6, 'longitude': -122.3, 'timestamp': 1718622189},  # numeric, not ISO
    'not a frame',
])
def test_infra3d_pano_info_malformed_frame_raises_api_error(frame):
    # A bad frame must surface as ImageryApiError (-> the street is FAILED), never as a raw KeyError/TypeError that
    # would escape process_street and kill the whole scan.
    with pytest.raises(cs.ImageryApiError, match='malformed'):
        cs.infra3d_pano_info({'value': [frame]}, 47.6, -122.3, 0.015)


def test_infra3d_campaigns_parses_uid_and_name():
    response = {'value': [{'uid': 'c1', 'name': '2024 Zürich'}, {'uid': 'c2'}]}
    assert cs.infra3d_campaigns(response) == [('c1', '2024 Zürich'), ('c2', None)]


@pytest.mark.parametrize('response', [{'message': 'Unauthorized'}, {'value': [{'name': 'no uid'}]}, {'value': ['x']}])
def test_infra3d_campaigns_unexpected_response_raises(response):
    with pytest.raises(cs.ImageryApiError):
        cs.infra3d_campaigns(response)


def test_choose_infra3d_campaigns_uses_the_only_campaign():
    assert cs.choose_infra3d_campaigns([('c1', 'only')], []) == ['c1']


def test_choose_infra3d_campaigns_honors_request():
    assert cs.choose_infra3d_campaigns([('c1', 'a'), ('c2', 'b')], ['c2', 'c1']) == ['c2', 'c1']


def test_choose_infra3d_campaigns_several_without_request_lists_them():
    with pytest.raises(ValueError, match=r'2 campaigns.*\n  c1  a\n  c2  b'):
        cs.choose_infra3d_campaigns([('c1', 'a'), ('c2', 'b')], [])


def test_choose_infra3d_campaigns_none_in_tenant():
    with pytest.raises(ValueError, match='0 campaigns'):
        cs.choose_infra3d_campaigns([], [])


def test_choose_infra3d_campaigns_unknown_request_rejected():
    # Filtering on a uid the tenant doesn't hold makes the knn query time out server-side, so catch it up front.
    with pytest.raises(ValueError, match='not in this tenant: c9'):
        cs.choose_infra3d_campaigns([('c1', 'a')], ['c1', 'c9'])


def test_infra3d_knn_url_encodes_pano_and_campaign_filter():
    url = cs._infra3d_knn_url('uzh', 47.6, -122.3, ['c1', 'c2'])
    assert url.startswith('https://api.infra3d.com/framegate/frames/uzh/knn/query?longitude=-122.3&latitude=47.6')
    assert url.endswith('&filter=type%20in%20%27%28calotte%2C%20cubemap%29%27%20and%20campaign_uid%20in%20%27%28c1'
                        '%2C%20c2%29%27')


def _jwt(claims):
    payload = base64.urlsafe_b64encode(json.dumps(claims).encode()).decode().rstrip('=')
    return 'header.%s.signature' % payload


def test_jwt_claims_decodes_unpadded_payload():
    assert cs._jwt_claims(_jwt({'exp': 1, 'scope': 'a b'})) == {'exp': 1, 'scope': 'a b'}


class _TokenResp:
    def __init__(self, status_code, token=None, text='error body'):
        self.status_code = status_code
        self._token = token
        self.text = text

    def json(self):
        return {'access_token': self._token}


def _auth(post, now):
    return cs.Infra3dAuth('id', 'secret', post=post, now=now)


def test_infra3d_auth_mints_token_and_reads_tenant_from_scope():
    calls = []

    def post(url, data, headers, timeout):
        calls.append((url, data))
        return _TokenResp(200, _jwt({'exp': 4000, 'scope': 'permission/edit framegate/uzh role/user'}))

    auth = _auth(post, now=lambda: 1000)
    headers = auth.headers()
    assert auth.tenant == 'uzh'
    assert headers['Authorization'].startswith('Bearer header.')
    assert headers['x-api-key'] == cs.INFRA3D_API_KEY
    assert calls == [(cs.INFRA3D_TOKEN_URL,
                      {'client_id': 'id', 'client_secret': 'secret', 'grant_type': 'client_credentials'})]


def test_infra3d_auth_reuses_token_until_near_expiry():
    clock = {'t': 1000}
    calls = {'n': 0}

    def post(url, data, headers, timeout):
        calls['n'] += 1
        return _TokenResp(200, _jwt({'exp': clock['t'] + 3600, 'scope': 'framegate/uzh'}))

    auth = _auth(post, now=lambda: clock['t'])
    auth.headers()
    clock['t'] += 3600 - cs.INFRA3D_TOKEN_REFRESH_MARGIN - 1  # still (just) outside the refresh margin
    auth.headers()
    assert calls['n'] == 1
    clock['t'] += 1  # now inside the margin -> refreshed
    auth.headers()
    assert calls['n'] == 2


def test_infra3d_auth_non_200_raises():
    auth = _auth(lambda url, data, headers, timeout: _TokenResp(401, text='bad client'), now=lambda: 0)
    with pytest.raises(cs.ImageryApiError, match='401'):
        auth.headers()


@pytest.mark.parametrize('scope', ['role/user', 'framegate/uzh framegate/uzh_winterthur'])
def test_infra3d_auth_scope_without_exactly_one_tenant_raises(scope):
    auth = _auth(lambda url, data, headers, timeout: _TokenResp(200, _jwt({'exp': 9, 'scope': scope})),
                 now=lambda: 0)
    with pytest.raises(cs.ImageryApiError, match='exactly one framegate'):
        auth.headers()


class _RawTokenResp:
    status_code = 200
    text = ''

    def __init__(self, body):
        self._body = body

    def json(self):
        return self._body


@pytest.mark.parametrize('body', [
    {'error': 'captive portal'},  # 200 without an access_token
    {'access_token': 'not-a-jwt'},  # no payload segment
    {'access_token': 'h.!!!.s'},  # payload isn't base64/JSON
    {'access_token': _jwt({'scope': 'framegate/uzh'})},  # no exp
    {'access_token': 42},
])
def test_infra3d_auth_unparseable_token_response_is_api_error(body):
    auth = _auth(lambda url, data, headers, timeout: _RawTokenResp(body), now=lambda: 0)
    with pytest.raises(cs.ImageryApiError, match='unexpected Infra3d token response'):
        auth.headers()


def test_infra3d_auth_failed_refresh_keeps_raising():
    # A refresh that fails validation must not commit the new token/expiry: otherwise the next call would see an
    # unexpired token, skip the refresh, and carry on with the stale tenant.
    responses = [_TokenResp(200, _jwt({'exp': 4000, 'scope': 'framegate/uzh'})),
                 _TokenResp(200, _jwt({'exp': 99999, 'scope': 'role/user'}))]
    auth = _auth(lambda url, data, headers, timeout: responses.pop(0), now=lambda: 5000)
    auth.headers()  # first token: fine
    with pytest.raises(cs.ImageryApiError):  # already past its expiry, so this refreshes -> rejected
        auth.headers()
    assert auth.tenant == 'uzh'
    with pytest.raises(IndexError):  # tries to refresh again rather than serving the rejected token
        auth.headers()


def test_summarize_dates():
    assert cs.summarize_dates([]) == (None, None, 0)
    assert cs.summarize_dates(['2020-05-05', '2019-01-01', '2019-06-01']) == ('2019-01-01', '2020-05-05', 3)


# --------------------------------------------------------------------------------------------------------------------
# The coverage rule: merge_ranges / covered_enough / CoverageWalk / street_has_no_imagery
# --------------------------------------------------------------------------------------------------------------------

def test_street_coverage_is_read_from_the_shared_file():
    # The same four numbers Explore and the server read, so the three can never drift apart (#5669).
    with open(os.path.join(cs.REPO_ROOT, cs.STREET_COVERAGE_FILE), encoding='utf-8') as handle:
        raw = json.load(handle)
    assert cs.STREET_COVERAGE == {key: float(raw[key]) for key in cs.STREET_COVERAGE_KEYS}
    assert cs.COVERAGE_RULE_ID == 'unseen<=50m,seen>=50%,window10m,hop50m'


def test_load_street_coverage_names_a_missing_key(tmp_path, monkeypatch):
    (tmp_path / 'conf').mkdir()
    (tmp_path / 'conf' / 'street-coverage.json').write_text(json.dumps({'maxUncoveredM': 50}))
    monkeypatch.setattr(cs, 'REPO_ROOT', str(tmp_path))
    with pytest.raises(KeyError, match='minCoveredFrac, panoWindowM, maxHopM'):
        cs._load_street_coverage()


def test_merge_ranges_clips_sorts_joins_and_rounds_like_the_server():
    # The cases StreetCoverageSpec pins, so the scan's arithmetic is the server's.
    assert cs.merge_ranges([(-5, 12), (95, 130), (140, 150)], 100) == [(0.0, 12.0), (95.0, 100.0)]
    assert cs.merge_ranges([(40, 60), (0, 20), (20, 30), (55, 70)], 100) == [(0.0, 30.0), (40.0, 70.0)]
    assert cs.merge_ranges([(1.23, 4.56)], 100) == [(1.2, 4.6)]
    assert cs.merge_ranges([], 100) == []
    assert cs.merge_ranges([(10, 10)], 100) == []


def test_covered_enough_needs_something_seen_and_holds_the_cap_and_the_floor():
    assert cs.covered_enough([], 10) is False
    assert cs.covered_enough([(0, 10)], 10) is True
    assert cs.covered_enough([(0, 100)], 150) is True
    assert cs.covered_enough([(0, 100)], 150.1) is False
    # One pano window at a corner of a 60 m street: 50 m unseen is within the cap, but a sixth is not half.
    assert cs.covered_enough([(0, 10)], 60) is False
    assert cs.covered_enough([(0, 30)], 60) is True


def test_coverage_walk_credits_windows_and_short_hops_only():
    walk = cs.CoverageWalk(200.0)
    walk.visit(10.0)
    walk.visit(40.0)    # a 30 m hop: the stretch between counts
    walk.visit(120.0)   # an 80 m hop: only the window counts
    assert walk.merged() == [(0.0, 50.0), (110.0, 130.0)]


def test_coverage_walk_settles_has_imagery_as_soon_as_enough_is_seen():
    walk = cs.CoverageWalk(150.0)
    for along in (0.0, 15.0, 30.0, 45.0, 60.0):
        walk.visit(along)
    assert walk.verdict(remaining_from_m=60.0) is None               # 70 of 150 seen: 80 m unseen is too much yet
    walk.visit(75.0)
    walk.visit(90.0)
    assert walk.verdict(remaining_from_m=90.0) == cs.HAS_IMAGERY     # 100 seen, 50 unseen: settled whatever follows


def test_coverage_walk_settles_no_imagery_once_the_rest_could_not_be_enough():
    # A 300 m street with imagery only at its start. Until the walk is a hop past the first 50 m, imagery at every
    # remaining point could still cover all but that; from 120 m on, the stretch between is already lost.
    walk = cs.CoverageWalk(300.0)
    walk.visit(0.0)
    assert walk.verdict(remaining_from_m=15.0) is None
    assert walk.verdict(remaining_from_m=60.0) is None
    assert walk.verdict(remaining_from_m=120.0) == cs.NO_IMAGERY


def test_coverage_walk_waits_for_a_pano_a_later_point_could_still_find_behind_it():
    # A 40 m hole early on, then panos up to 105 m. At the 180 m point, measured from the point itself the stretch
    # back to 130 m is lost and the street is flagged; but that point's 25 m search can find a pano at 155 m, a hop
    # from the last one, which keeps the street at 40 m unseen.
    def walk_to_105(reach_m: float) -> cs.CoverageWalk:
        walk = cs.CoverageWalk(300.0, reach_m=reach_m)
        for along in (0.0, 15.0, 75.0, 90.0, 105.0):
            walk.visit(along)
        return walk

    assert walk_to_105(0.0).verdict(remaining_from_m=180.0) == cs.NO_IMAGERY
    walk = walk_to_105(25.0)
    assert walk.verdict(remaining_from_m=180.0) is None
    walk.visit(155.0)
    assert walk.merged() == [(0.0, 25.0), (65.0, 165.0)]


def test_coverage_walk_flags_a_hole_longer_than_the_cap_even_with_both_ends_covered():
    # Explore would hop the hole, but nobody could look at the sidewalk in it (#5669).
    walk = cs.CoverageWalk(200.0)
    for along in (0.0, 15.0, 30.0, 45.0):
        walk.visit(along)
    for along in (125.0, 140.0, 155.0, 170.0, 185.0, 200.0):
        walk.visit(along)
    assert walk.verdict() == cs.NO_IMAGERY
    assert walk.merged() == [(0.0, 55.0), (115.0, 200.0)]


def test_street_has_no_imagery_walks_points_in_order_and_stops_early():
    fetched = []

    def lazy_points():
        # A 300 m street with no imagery anywhere: the 15 m sampling reaches 120 m before the rest can't save it.
        for along in range(0, 301, 15):
            fetched.append(along)
            yield (False, float(along), float(along))

    assert cs.street_has_no_imagery(lazy_points(), 300.0) is True
    assert fetched[-1] < 300
    assert cs.street_has_no_imagery(((True, float(a), float(a)) for a in range(0, 301, 15)), 300.0) is False
    assert cs.street_has_no_imagery([], 300.0) is True


def test_street_has_no_imagery_credits_the_pano_where_it_sits_not_where_it_was_asked_for():
    # Every query answered with the one pano at the street's start: it covers 10 m, not the whole street.
    points = [(True, 0.0, float(a)) for a in range(0, 76, 15)]
    assert cs.street_has_no_imagery(points, 75.0) is True
    assert cs.street_has_no_imagery([(True, float(a), float(a)) for a in range(0, 76, 15)], 75.0) is False


def test_street_length_and_along_street_measure_geodesically():
    assert cs.street_length_m(_LINE_60) == pytest.approx(75.1, abs=0.5)
    length = cs.street_length_m(_LINE_60)
    assert cs.along_street_m(_LINE_60, length, 47.60, -122.300) == pytest.approx(0.0, abs=0.01)
    assert cs.along_street_m(_LINE_60, length, 47.60, -122.2995) == pytest.approx(length / 2, abs=0.1)
    assert cs.along_street_m(_LINE_60, length, 47.60, -122.298) == pytest.approx(length, abs=0.01)


def test_along_street_measures_a_bend_in_metres_not_degrees():
    # 100 m north then 100 m east: a degree of longitude is two thirds of a degree of latitude at this latitude, so the
    # corner sits at 60% of the degree-space length but halfway along the street.
    corner = _offset(_LAT, _LNG, north_m=100)
    end = _offset(corner[1], corner[0], east_m=100)
    bent = LineString([(_LNG, _LAT), corner, end])
    length = cs.street_length_m(bent)
    assert length == pytest.approx(200, abs=0.5)
    assert cs.along_street_m(bent, length, corner[1], corner[0]) == pytest.approx(100, abs=0.5)
    beside_east_leg = _offset(corner[1], corner[0], east_m=30, north_m=5)
    assert cs.along_street_m(bent, length, beside_east_leg[1], beside_east_leg[0]) == pytest.approx(130, abs=0.5)


# --------------------------------------------------------------------------------------------------------------------
# make_fetch (retry) + rate limiter
# --------------------------------------------------------------------------------------------------------------------


def test_make_fetch_retries_then_succeeds(monkeypatch):
    calls = {'n': 0}

    def flaky(url):
        calls['n'] += 1
        if calls['n'] < 2:
            raise requests.exceptions.ConnectionError('transient')
        return {'ok': True}

    monkeypatch.setattr(cs, '_get_json', flaky)
    sleeps = []
    fetch = cs.make_fetch(max_attempts=3, sleep=sleeps.append)
    assert fetch('http://x') == {'ok': True}
    assert calls['n'] == 2
    assert len(sleeps) == 1  # slept once between the two attempts


def test_make_fetch_reraises_after_max_attempts(monkeypatch):
    def always_fail(url):
        raise requests.exceptions.ConnectionError('down')

    monkeypatch.setattr(cs, '_get_json', always_fail)
    fetch = cs.make_fetch(max_attempts=2, sleep=lambda _seconds: None)
    with pytest.raises(requests.exceptions.RequestException):
        fetch('http://x')


def test_get_json_retries_gsv_unknown_error(monkeypatch):
    answers = [{'status': 'UNKNOWN_ERROR'}, {'status': 'OK', 'date': '2024-05'}]

    class _Resp:
        def json(self):
            return answers.pop(0)

    monkeypatch.setattr(cs.requests, 'request', lambda **_kwargs: _Resp())
    sleeps = []
    fetch = cs.make_fetch(max_attempts=3, sleep=sleeps.append)
    assert fetch('http://x')['status'] == 'OK'
    assert len(sleeps) == 1  # one retry, not a failed street


def test_get_json_defaults_to_get(monkeypatch):
    class _Resp:
        def json(self):
            return {'ok': True}

    seen = {}

    def request(**kwargs):
        seen.update(kwargs)
        return _Resp()

    monkeypatch.setattr(cs.requests, 'request', request)
    assert cs._get_json('http://x') == {'ok': True}
    assert seen == {'url': 'http://x', 'method': 'GET', 'timeout': cs.REQUEST_TIMEOUT}


def test_get_json_passes_method_and_headers_through(monkeypatch):
    seen = {}

    class _Resp:
        def json(self):
            return {}

    def request(**kwargs):
        seen.update(kwargs)
        return _Resp()

    monkeypatch.setattr(cs.requests, 'request', request)
    cs._get_json('http://x', method='POST', headers={'x-api-key': 'k'})
    assert (seen['method'], seen['headers']) == ('POST', {'x-api-key': 'k'})


def test_make_fetch_forwards_kwargs(monkeypatch):
    seen = {}
    monkeypatch.setattr(cs, '_get_json', lambda url, **kwargs: seen.update(kwargs) or {'ok': True})
    assert cs.make_fetch(sleep=lambda _s: None)('http://x', method='POST') == {'ok': True}
    assert seen == {'method': 'POST'}


def test_mapillary_bbox_url_appends_four_coords():
    url = cs._mapillary_bbox_url('http://m?access_token=k', 47.6, -122.3, 0.025)
    assert url.startswith('http://m?access_token=k&bbox=')
    assert len(url.split('&bbox=')[1].split(',')) == 4


def test_make_fetch_acquires_a_rate_limiter_token(monkeypatch):
    monkeypatch.setattr(cs, '_get_json', lambda url: {'ok': True})
    acquired = []

    class _Limiter:
        def acquire(self):
            acquired.append(1)

    cs.make_fetch(sleep=lambda _s: None, rate_limiter=_Limiter())('http://x')
    assert acquired == [1]  # a token was taken before the request


def test_rate_limiter_allows_burst_up_to_capacity():
    sleeps = []
    limiter = cs.RateLimiter(max_per_second=2, capacity=2, monotonic=lambda: 0.0, sleep=sleeps.append)
    limiter.acquire()
    limiter.acquire()
    assert sleeps == []  # a full bucket lets two through with no waiting


def test_rate_limiter_throttles_when_depleted():
    clock = {'t': 0.0}
    sleeps = []

    def sleep(seconds):
        sleeps.append(seconds)
        clock['t'] += seconds  # advance the fake clock so the bucket refills

    limiter = cs.RateLimiter(max_per_second=2, capacity=2, monotonic=lambda: clock['t'], sleep=sleep)
    limiter.acquire()
    limiter.acquire()  # bucket now empty
    limiter.acquire()  # must wait ~0.5 s for one token to refill at 2/s
    assert sleeps == [pytest.approx(0.5)]


# --------------------------------------------------------------------------------------------------------------------
# process_street (fetch stubbed directly, no network)
# --------------------------------------------------------------------------------------------------------------------


def _street(line, street_edge_id=100, region_id=1):
    """A street row as main builds it: endpoints from the line, and the redistributed copy the walk samples."""
    x1, y1 = line.coords[0]
    x2, y2 = line.coords[-1]
    return pd.Series({'street_edge_id': street_edge_id, 'region_id': region_id, 'x1': x1, 'y1': y1, 'x2': x2, 'y2': y2,
                      'geom': line, 'sample_geom': cs.redistribute_vertices(line)})


def _run_process(line, api, fetch):
    return cs.process_street(_street(line), api, fetch, 'gsv&radius=25', 'mapillary')


def test_process_street_gsv_no_imagery():
    result = _run_process(_LINE_60, 'GSV', lambda url: {'status': 'ZERO_RESULTS'})
    assert (result.street_edge_id, result.region_id, result.outcome) == (100, 1, cs.NO_IMAGERY)
    assert (result.oldest_capture, result.newest_capture, result.n_panos) == (None, None, 0)


def test_process_street_gsv_has_imagery_without_dates():
    # Imagery present but the responses carry no 'date' -> no capture dates collected.
    result = _run_process(_LINE_60, 'GSV', lambda url: {'status': 'OK'})
    assert result.outcome == cs.HAS_IMAGERY
    assert (result.oldest_capture, result.newest_capture, result.n_panos) == (None, None, 0)


def test_process_street_captures_capture_date_range():
    # The first two fetches are the endpoints (older imagery); along-street points see newer -> a date range.
    calls = {'n': 0}

    def fetch(url):
        calls['n'] += 1
        return {'status': 'OK', 'date': '2018-01' if calls['n'] <= 2 else '2021-07-15'}

    result = _run_process(_LINE_60, 'GSV', fetch)
    assert result.outcome == cs.HAS_IMAGERY
    assert result.oldest_capture == '2018-01-01'
    assert result.newest_capture == '2021-07-15'
    assert result.n_panos >= 3


def test_process_street_gsv_points_missing_imagery():
    # Both endpoints (the first two fetches) have imagery; the along-street points do not.
    calls = {'n': 0}

    def fetch(url):
        calls['n'] += 1
        return {'status': 'OK'} if calls['n'] <= 2 else {'status': 'ZERO_RESULTS'}

    assert _run_process(_LINE_60, 'GSV', fetch).outcome == cs.NO_IMAGERY


def test_process_street_mapillary_has_imagery():
    assert _run_process(_LINE_60, 'Mapillary', lambda url: {'data': [_image_near(url)]}).outcome == cs.HAS_IMAGERY


def test_process_street_mapillary_credits_a_pano_where_it_sits():
    # One picture at the street's start, however many boxes it falls in, covers 10 m of a 75 m street (#5669).
    assert _run_process(_LINE_60, 'Mapillary', lambda url: {'data': [_image()]}).outcome == cs.NO_IMAGERY


def test_process_street_mapillary_no_imagery():
    assert _run_process(_LINE_60, 'Mapillary', lambda url: {'data': []}).outcome == cs.NO_IMAGERY


def test_process_street_mapillary_captures_date_range():
    # The first two fetches are the endpoints (older imagery); along-street points see newer imagery -> a date range.
    calls = {'n': 0}

    def fetch(url):
        calls['n'] += 1
        captured_at = _JUN_2019_MS if calls['n'] <= 2 else _JUL_2021_MS
        return {'data': [_image_near(url, image_id=calls['n'], captured_at=captured_at)]}

    result = _run_process(_LINE_60, 'Mapillary', fetch)
    assert result.outcome == cs.HAS_IMAGERY
    assert result.oldest_capture == '2019-06-08'
    assert result.newest_capture == '2021-07-15'
    assert result.n_panos >= 3


def test_process_street_panoramax_has_imagery_with_dates():
    seen = []

    def fetch(url, **kwargs):
        seen.append((url, kwargs))
        return {'features': [_pnx_feature_near(url, 2, 'old', _JUN_2019_ISO),
                             _pnx_feature_near(url, 20, 'new', _NOW_ISO)]}

    result = _run_process(_LINE_60, 'Panoramax', fetch)
    assert result.outcome == cs.HAS_IMAGERY
    # Every point records the viewer's pick, the near old picture, though a newer one is in every box.
    assert (result.oldest_capture, result.newest_capture) == ('2019-06-08', '2019-06-08')
    assert result.n_panos >= 3
    assert all(url.startswith(cs.PANORAMAX_SEARCH_URL + '&bbox=') for url, _ in seen)
    # The keyless API has nothing but the User-Agent to say whose traffic this is.
    assert all(kwargs['headers'] is cs.PANORAMAX_HEADERS for _, kwargs in seen)


def test_process_street_panoramax_no_imagery():
    assert _run_process(_LINE_60, 'Panoramax', lambda url, **kwargs: {'features': []}).outcome == cs.NO_IMAGERY


def test_panoramax_bbox_url_appends_four_coords():
    url = cs._panoramax_bbox_url(47.6, -122.3, 0.025)
    assert url.startswith(cs.PANORAMAX_SEARCH_URL + '&bbox=')
    assert len(url.split('&bbox=')[1].split(',')) == 4


class _FakeInfra3dAuth:
    tenant = 'uzh'

    def headers(self):
        return {'Authorization': 'Bearer t'}


def _run_process_infra3d(line, fetch):
    scan = cs.Infra3dScan(_FakeInfra3dAuth(), ['c1'])
    return cs.process_street(_street(line), 'Infra3d', fetch, None, None, infra3d=scan)


def _frame_at(url, timestamp='2024-06-17T11:23:09.795417+00:00'):
    # Echoing the query point back as the nearest frame means every checked point has imagery.
    query = dict(part.split('=') for part in url.split('?')[1].split('&'))
    return {'value': [{'latitude': float(query['latitude']), 'longitude': float(query['longitude']),
                       'timestamp': timestamp, 'type': 'cubemap'}]}


def test_process_street_infra3d_has_imagery_with_dates():
    seen = []

    def fetch(url, **kwargs):
        seen.append((url, kwargs))
        return _frame_at(url)

    result = _run_process_infra3d(_LINE_60, fetch)
    assert result.outcome == cs.HAS_IMAGERY
    assert (result.oldest_capture, result.newest_capture) == ('2024-06-17', '2024-06-17')
    assert result.n_panos >= 3
    assert all(url.startswith('https://api.infra3d.com/framegate/frames/uzh/knn/query?') for url, _ in seen)
    assert all('campaign_uid%20in%20%27%28c1%29%27' in url for url, _ in seen)
    assert all(kw == {'method': 'POST', 'headers': {'Authorization': 'Bearer t'}} for _, kw in seen)


def test_process_street_infra3d_nearest_frame_too_far_is_no_imagery():
    # The API answers (nearest frame ~1 km away), but nothing is within radius.
    far = {'value': [{'latitude': 47.61, 'longitude': -122.3, 'timestamp': '2024-01-01T00:00:00+00:00'}]}
    assert _run_process_infra3d(_LINE_60, lambda url, **kw: far).outcome == cs.NO_IMAGERY


def test_process_street_infra3d_bad_response_is_failed():
    assert _run_process_infra3d(_LINE_60, lambda url, **kw: {'message': 'Unauthorized'}).outcome == cs.FAILED

def test_process_street_records_the_largest_street_offset():
    # One point's pano sits well off the centerline and the rest sit on it; the worst one is what gets recorded, so a
    # single off-street pano can't be averaged away by a well-covered street.
    calls = {'n': 0}

    def fetch(url):
        calls['n'] += 1
        return _gsv_pano_north_of_query(url, 12 if calls['n'] == 3 else 0)

    result = _run_process(_LINE_60, 'GSV', fetch)
    assert result.outcome == cs.HAS_IMAGERY
    assert result.max_cross_track_m == pytest.approx(12, abs=0.1)


def test_process_street_without_pano_positions_records_no_offset():
    result = _run_process(_LINE_60, 'GSV', lambda url: {'status': 'OK'})  # imagery, but no location field
    assert result.outcome == cs.HAS_IMAGERY
    assert result.max_cross_track_m is None


def test_process_street_request_error_is_failed():
    def boom(url):
        raise requests.exceptions.ConnectionError('down')

    assert _run_process(_LINE_60, 'GSV', boom).outcome == cs.FAILED


def test_process_street_api_error_is_failed():
    assert _run_process(_LINE_60, 'Mapillary',
                        lambda url: {'error': {'code': 400, 'message': 'bad'}}).outcome == cs.FAILED


def test_process_street_point_error_is_failed():
    # Endpoints OK, but a point fetch raises mid-walk -> the whole street is FAILED.
    calls = {'n': 0}

    def fetch(url):
        calls['n'] += 1
        if calls['n'] <= 2:
            return {'status': 'OK'}
        raise requests.exceptions.ConnectionError('down')

    assert _run_process(_LINE_60, 'GSV', fetch).outcome == cs.FAILED


# --------------------------------------------------------------------------------------------------------------------
# persistence: load_processed / append_checkpoint / _write_ids_csv / finalize_outputs
# --------------------------------------------------------------------------------------------------------------------


def _checkpoint_at(path, outcomes, radius_m=25.0, limit_m=0.0):
    """Writes a current-schema checkpoint holding one row per outcome, each checked at ``radius_m`` and ``limit_m``."""
    for street_edge_id, outcome in enumerate(outcomes, start=1):
        cs.append_checkpoint(cs.StreetResult(street_edge_id, 1, outcome, None, None, 0, None, radius_m, limit_m,
                                             cs.COVERAGE_RULE_ID), str(path))


def test_load_processed_no_file(tmp_path):
    assert cs.load_processed(str(tmp_path / 'missing.csv'), 25) == set()


def test_load_processed_excludes_failed(tmp_path):
    checkpoint = tmp_path / 'cp.csv'
    _checkpoint_at(checkpoint, [cs.NO_IMAGERY, cs.HAS_IMAGERY, cs.FAILED])
    assert cs.load_processed(str(checkpoint), 25) == {1, 2}


def test_load_processed_refuses_a_checkpoint_from_an_older_scan(tmp_path):
    # Appending 8-field rows under an older header made the file unparseable for finalize_outputs and every later run.
    checkpoint = tmp_path / 'cp.csv'
    pd.DataFrame({'street_edge_id': [1], 'region_id': [1], 'outcome': [cs.HAS_IMAGERY]}).to_csv(checkpoint,
                                                                                               index=False)
    with pytest.raises(cs.CheckpointMismatchError, match='older version'):
        cs.load_processed(str(checkpoint), 25)


def test_load_processed_refuses_a_checkpoint_settled_under_another_coverage_rule(tmp_path):
    # Rows reached under other numbers carry another definition of "has imagery" (#5669).
    checkpoint = tmp_path / 'cp.csv'
    _checkpoint_at(checkpoint, [cs.HAS_IMAGERY])
    rows = pd.read_csv(checkpoint)
    rows['coverage_rule'] = ['unseen<=25m,seen>=90%,window10m,hop50m']
    rows.to_csv(checkpoint, index=False)
    with pytest.raises(cs.CheckpointMismatchError, match='coverage rule unseen<=25m'):
        cs.load_processed(str(checkpoint), 25, 0.0)


@pytest.mark.parametrize('radii', [[15.0], [25.0, 15.0], [None]])
def test_load_processed_refuses_a_checkpoint_from_another_radius(tmp_path, radii):
    # Resuming across a radius change would mix two definitions of "has imagery" into one set of outputs.
    checkpoint = tmp_path / 'cp.csv'
    for street_edge_id, radius in enumerate(radii, start=1):
        cs.append_checkpoint(cs.StreetResult(street_edge_id, 1, cs.HAS_IMAGERY, None, None, 0, None, radius, 0.0,
                                             cs.COVERAGE_RULE_ID),
                             str(checkpoint))
    with pytest.raises(cs.CheckpointMismatchError, match='search radius'):
        cs.load_processed(str(checkpoint), 25)


def test_append_checkpoint_writes_header_then_appends(tmp_path):
    checkpoint = str(tmp_path / 'cp.csv')
    cs.append_checkpoint(cs.StreetResult(1, 10, cs.NO_IMAGERY, None, None, 0, None, 25.0, 15.0, cs.COVERAGE_RULE_ID),
                         checkpoint)
    cs.append_checkpoint(cs.StreetResult(2, 20, cs.HAS_IMAGERY, '2019-06-01', '2020-01-01', 5, 3.4, 25.0, 15.0,
                                         cs.COVERAGE_RULE_ID),
                         checkpoint)
    written = pd.read_csv(checkpoint)
    assert list(written.columns) == cs.CHECKPOINT_COLUMNS
    assert written['street_edge_id'].tolist() == [1, 2]
    assert written['outcome'].tolist() == [cs.NO_IMAGERY, cs.HAS_IMAGERY]
    assert written['n_panos'].tolist() == [0, 5]
    assert written['max_cross_track_m'].tolist() == [pytest.approx(float('nan'), nan_ok=True), 3.4]
    assert written['search_radius_m'].tolist() == [25.0, 25.0]
    assert written['cross_track_limit_m'].tolist() == [15.0, 15.0]


def test_write_ids_csv_coerces_to_int(tmp_path):
    out = tmp_path / 'ids.csv'
    cs._write_ids_csv(pd.DataFrame({'street_edge_id': [1.0, 2.0], 'region_id': [10.0, 20.0]}), str(out))
    written = pd.read_csv(out)
    assert written['street_edge_id'].tolist() == [1, 2]
    assert written['street_edge_id'].dtype.kind == 'i'


def _settled_checkpoint(rows):
    """Build a checkpoint DataFrame from row tuples, padding omitted columns with None, the radius with 25 m, the
    cross-track limit with the default a GSV run applies and the coverage rule with the one in force."""
    padded = [tuple(row) + (None,) * (len(cs.CHECKPOINT_COLUMNS) - 3 - len(row))
              + (25.0, cs.DEFAULT_CROSS_TRACK_LIMIT_M, cs.COVERAGE_RULE_ID) for row in rows]
    return pd.DataFrame(padded, columns=cs.CHECKPOINT_COLUMNS)


def test_finalize_outputs_dedups_keep_last_and_writes_summary(tmp_path):
    checkpoint = str(tmp_path / 'cp.csv')
    output, failed, summary = (str(tmp_path / f) for f in ('out.csv', 'failed.csv', 'summary.csv'))
    # Street 3 failed, then succeeded as no_imagery on retry -> keep the later outcome.
    _settled_checkpoint([
        (1, 1, cs.NO_IMAGERY, None, None, 0, None),
        (2, 1, cs.HAS_IMAGERY, '2019-01-01', '2020-05-05', 4, 3.4),
        (3, 1, cs.FAILED, None, None, 0, None),
        (3, 1, cs.NO_IMAGERY, None, None, 0, None),
    ]).to_csv(checkpoint, index=False)

    cs.finalize_outputs(checkpoint, output, failed, summary)

    assert pd.read_csv(output)['street_edge_id'].tolist() == [1, 3]
    assert pd.read_csv(failed).empty   # written even when nothing failed, so a stale list can't survive a rerun
    summary_df = pd.read_csv(summary).set_index('street_edge_id').sort_index()
    assert list(summary_df.index) == [1, 2, 3]  # all settled (failed excluded)
    assert bool(summary_df.loc[2, 'has_imagery']) is True
    assert bool(summary_df.loc[1, 'has_imagery']) is False
    assert summary_df.loc[2, 'newest_capture'] == '2020-05-05'
    assert summary_df.loc[2, 'max_cross_track_m'] == 3.4


def test_finalize_outputs_writes_failed_file(tmp_path):
    checkpoint = str(tmp_path / 'cp.csv')
    output, failed, summary = (str(tmp_path / f) for f in ('out.csv', 'failed.csv', 'summary.csv'))
    _settled_checkpoint([
        (1, 1, cs.NO_IMAGERY, None, None, 0, None),
        (2, 1, cs.FAILED, None, None, 0, None),
    ]).to_csv(checkpoint, index=False)

    cs.finalize_outputs(checkpoint, output, failed, summary)

    assert pd.read_csv(output)['street_edge_id'].tolist() == [1]
    assert pd.read_csv(failed)['street_edge_id'].tolist() == [2]
    assert pd.read_csv(summary)['street_edge_id'].tolist() == [1]  # failed streets are not summarized


def test_finalize_outputs_without_checkpoint_writes_empty(tmp_path):
    output, failed, summary = (str(tmp_path / f) for f in ('out.csv', 'failed.csv', 'summary.csv'))
    cs.finalize_outputs(str(tmp_path / 'missing.csv'), output, failed, summary)
    assert pd.read_csv(output).empty
    assert pd.read_csv(summary).empty


# --------------------------------------------------------------------------------------------------------------------
# main (HTTP mocked)
# --------------------------------------------------------------------------------------------------------------------

# Every city's data files live in their own db/onboarding/<city-id>/ dir, so main() tests pass this everywhere.
_CITY = 'testville-wa'


@pytest.fixture(autouse=True)
def _no_real_server_key(monkeypatch):
    """Keeps the container's real key out of every test, and out of any URL a failing assertion prints."""
    monkeypatch.delenv('GOOGLE_MAPS_SERVER_KEY', raising=False)


def _write_street_csv(directory, streets):
    rows = []
    for street_edge_id, region_id, line in streets:
        x1, y1 = line.coords[0]
        x2, y2 = line.coords[-1]
        rows.append({'street_edge_id': street_edge_id, 'region_id': region_id,
                     'x1': x1, 'y1': y1, 'x2': x2, 'y2': y2, 'geom': wkb.dumps(line, hex=True)})
    path = directory / cs.INPUT_FILE.format(_CITY)
    path.parent.mkdir(parents=True, exist_ok=True)
    pd.DataFrame(rows).to_csv(path, index=False)


def _setup(monkeypatch, tmp_path, streets, env_var='GOOGLE_MAPS_API_KEY'):
    _write_street_csv(tmp_path, streets)
    # Point the script's repo root at tmp_path, then run from an unrelated CWD that has neither the input CSV nor a
    # db/ dir. This makes every main() test a regression check that the script resolves its files against the repo
    # root rather than the working directory (running from scripts/ used to fail at 0% progress, #4359).
    monkeypatch.setattr(cs, 'REPO_ROOT', str(tmp_path))
    elsewhere = tmp_path / 'elsewhere'
    elsewhere.mkdir()
    monkeypatch.chdir(elsewhere)
    monkeypatch.setenv(env_var, 'dummy')


def _output(tmp_path):
    return pd.read_csv(tmp_path / cs.OUTPUT_FILE.format(_CITY))


def _summary(tmp_path):
    return pd.read_csv(tmp_path / cs.SUMMARY_FILE.format(_CITY)).set_index('street_edge_id')


def test_main_requires_a_city_id():
    with pytest.raises(SystemExit):
        cs.main(['--gsv'])


def test_main_requires_a_provider_flag():
    with pytest.raises(SystemExit):
        cs.main(['--city-id', _CITY])


def test_main_rejects_both_flags():
    with pytest.raises(SystemExit):
        cs.main(['--city-id', _CITY, '--gsv', '--mapillary'])


def test_main_missing_api_key_returns_1(monkeypatch):
    monkeypatch.delenv('GOOGLE_MAPS_API_KEY', raising=False)
    assert cs.main(['--city-id', _CITY, '--gsv']) == 1


@pytest.mark.parametrize('server_key, expected_key', [('server', 'server'), ('', 'dummy'), (None, 'dummy')])
def test_main_gsv_prefers_the_server_key(monkeypatch, tmp_path, server_key, expected_key):
    _setup(monkeypatch, tmp_path, [(200, 1, _LINE_61)])
    if server_key is not None:
        monkeypatch.setenv('GOOGLE_MAPS_SERVER_KEY', server_key)
    urls = []
    monkeypatch.setattr(cs, '_get_json', lambda url: urls.append(url) or {'status': 'ZERO_RESULTS'})
    assert cs.main(['--city-id', _CITY, '--gsv', '--max-qps', '1000']) == 0
    assert urls and all(f'&key={expected_key}&' in url for url in urls)


def test_main_missing_input_csv_returns_1(monkeypatch, tmp_path):
    monkeypatch.setattr(cs, 'REPO_ROOT', str(tmp_path))
    monkeypatch.setenv('GOOGLE_MAPS_API_KEY', 'dummy')
    assert cs.main(['--city-id', 'no-such-city', '--gsv']) == 1


def test_main_happy_mixed_outcomes_and_summary(monkeypatch, tmp_path):
    _setup(monkeypatch, tmp_path, [(100, 1, _LINE_60), (200, 1, _LINE_61)])
    # Street 200 (lat 47.61) has imagery everywhere; street 100 (lat 47.6) has none.
    monkeypatch.setattr(cs, '_get_json',
                        lambda url: {'status': 'OK'} if '47.61' in url else {'status': 'ZERO_RESULTS'})
    # High QPS so the rate limiter never actually throttles the test; --workers exercises the thread pool.
    assert cs.main(['--city-id', _CITY, '--gsv', '--workers', '4', '--max-qps', '1000']) == 0
    assert _output(tmp_path)['street_edge_id'].tolist() == [100]
    summary = _summary(tmp_path)
    assert sorted(summary.index) == [100, 200]
    assert bool(summary.loc[200, 'has_imagery']) is True
    assert bool(summary.loc[100, 'has_imagery']) is False


def test_main_summary_captures_capture_dates(monkeypatch, tmp_path):
    _setup(monkeypatch, tmp_path, [(200, 1, _LINE_61)])
    monkeypatch.setattr(cs, '_get_json', lambda url: {'status': 'OK', 'date': '2021-08'})
    assert cs.main(['--city-id', _CITY, '--gsv', '--max-qps', '1000']) == 0
    summary = _summary(tmp_path)
    assert summary.loc[200, 'newest_capture'] == '2021-08-01'
    assert summary.loc[200, 'n_panos'] >= 1


def test_main_runs_from_a_different_working_directory(monkeypatch, tmp_path):
    # Regression for #4359: running from scripts/ (a dir without a db/ subdir) used to fail silently at 0% progress,
    # because the first checkpoint write hit a CWD-relative db/ path that didn't exist. Anchoring to the repo root
    # fixes it: here we run from a scripts/ dir that has neither the input CSV nor db/, and the scan still completes.
    _write_street_csv(tmp_path, [(100, 1, _LINE_60)])
    monkeypatch.setattr(cs, 'REPO_ROOT', str(tmp_path))
    scripts_dir = tmp_path / 'scripts'
    scripts_dir.mkdir()
    monkeypatch.chdir(scripts_dir)
    monkeypatch.setenv('GOOGLE_MAPS_API_KEY', 'dummy')
    monkeypatch.setattr(cs, '_get_json', lambda url: {'status': 'ZERO_RESULTS'})  # no imagery -> flagged

    assert cs.main(['--city-id', _CITY, '--gsv']) == 0
    # Output and checkpoint land under the repo root's db/, not the scripts/ working directory.
    assert _output(tmp_path)['street_edge_id'].tolist() == [100]
    assert not (scripts_dir / 'db').exists()


def test_main_resumes_from_checkpoint(monkeypatch, tmp_path):
    _setup(monkeypatch, tmp_path, [(100, 1, _LINE_60), (200, 1, _LINE_61)])
    _settled_checkpoint([(100, 1, cs.HAS_IMAGERY, '2019-01-01', '2019-01-01', 3)]).to_csv(
        tmp_path / cs.CHECKPOINT_FILE.format(_CITY, 'gsv'), index=False)
    monkeypatch.setattr(cs, '_get_json', lambda url: {'status': 'ZERO_RESULTS'})
    assert cs.main(['--city-id', _CITY, '--gsv']) == 0
    # 100 was already settled (has imagery) and skipped; only 200 was processed -> flagged.
    assert _output(tmp_path)['street_edge_id'].tolist() == [200]


def test_progress_bar_resumes_at_prior_position(monkeypatch, tmp_path):
    # The bar tracks the whole city (total) and is seeded with already-settled streets (initial) so a resumed scan
    # picks up at its prior percentage rather than restarting at 0% (requested on #4360).
    _setup(monkeypatch, tmp_path, [(100, 1, _LINE_60), (200, 1, _LINE_61), (300, 1, _LINE_60)])
    _settled_checkpoint([(100, 1, cs.HAS_IMAGERY, '2019-01-01', '2019-01-01', 3),
                         (200, 1, cs.NO_IMAGERY, None, None, 0)]).to_csv(
        tmp_path / cs.CHECKPOINT_FILE.format(_CITY, 'gsv'), index=False)
    monkeypatch.setattr(cs, '_get_json', lambda url: {'status': 'ZERO_RESULTS'})

    captured = {}

    def spy_tqdm(iterable, **kwargs):
        captured.update(kwargs)
        return iterable

    monkeypatch.setattr(cs, 'tqdm', spy_tqdm)
    assert cs.main(['--city-id', _CITY, '--gsv']) == 0
    # 3 streets total, 2 already settled -> bar starts at 2/3, not 0/3.
    assert captured['total'] == 3
    assert captured['initial'] == 2


def test_main_fail_soft_records_failed_streets(monkeypatch, tmp_path):
    _setup(monkeypatch, tmp_path, [(100, 1, _LINE_60)])
    monkeypatch.setattr(cs.time, 'sleep', lambda *_a: None)  # neutralize backoff waits

    def boom(url):
        raise requests.exceptions.ConnectionError('down')

    monkeypatch.setattr(cs, '_get_json', boom)
    assert cs.main(['--city-id', _CITY, '--gsv', '--max-qps', '1000']) == 0  # the scan completes despite the failure
    assert _output(tmp_path).empty
    assert pd.read_csv(tmp_path / cs.FAILED_FILE.format(_CITY))['street_edge_id'].tolist() == [100]


def test_main_mapillary_branch(monkeypatch, tmp_path):
    _setup(monkeypatch, tmp_path, [(100, 1, _LINE_60)], env_var='MAPILLARY_ACCESS_TOKEN')
    monkeypatch.setattr(cs, '_get_json', lambda url: {'data': []})  # no imagery
    assert cs.main(['--city-id', _CITY, '--mapillary']) == 0
    assert _output(tmp_path)['street_edge_id'].tolist() == [100]


def test_main_panoramax_branch_needs_no_key(monkeypatch, tmp_path, capsys):
    _setup(monkeypatch, tmp_path, [(100, 1, _LINE_60)])
    for var in ('GOOGLE_MAPS_API_KEY', 'MAPILLARY_ACCESS_TOKEN'):
        monkeypatch.delenv(var, raising=False)
    monkeypatch.setattr(cs, '_get_json', lambda url, **kwargs: {'features': []})  # no imagery
    assert cs.main(['--city-id', _CITY, '--panoramax']) == 0
    assert 'no credential needed' in capsys.readouterr().out
    assert _output(tmp_path)['street_edge_id'].tolist() == [100]


def test_main_mapillary_requests_and_records_capture_dates(monkeypatch, tmp_path):
    _setup(monkeypatch, tmp_path, [(200, 1, _LINE_61)], env_var='MAPILLARY_ACCESS_TOKEN')
    urls = []

    def fake_get_json(url):
        urls.append(url)
        return {'data': [_image_near(url)]}

    monkeypatch.setattr(cs, '_get_json', fake_get_json)
    assert cs.main(['--city-id', _CITY, '--mapillary', '--max-qps', '1000']) == 0
    # Every request must ask for the fields score_pano ranks on — a default response carries only `id`.
    assert urls
    for field in ('captured_at', 'geometry', 'computed_geometry', 'width'):
        assert all(field in url.split('fields=')[1].split('&')[0] for url in urls)
    summary = _summary(tmp_path)
    assert bool(summary.loc[200, 'has_imagery']) is True
    assert summary.loc[200, 'newest_capture'] == '2021-07-15'
    assert summary.loc[200, 'n_panos'] >= 1


def _infra3d_token_post(status_code=200):
    def post(url, data, headers, timeout):
        return _TokenResp(status_code, _jwt({'exp': 10 ** 10, 'scope': 'framegate/uzh'}))
    return post


def _setup_infra3d(monkeypatch, tmp_path, campaigns, seen=None):
    """Fakes a tenant holding ``campaigns`` (``(uid, name)`` pairs) whose every knn query finds no imagery."""
    _setup(monkeypatch, tmp_path, [(100, 1, _LINE_60)], env_var='INFRA3D_CLIENT_ID')
    monkeypatch.setenv('INFRA3D_CLIENT_SECRET', 'dummy')
    monkeypatch.setattr(cs.requests, 'post', _infra3d_token_post())

    def get_json(url, **kwargs):
        if seen is not None:
            seen.append(url)
        if url == 'https://api.infra3d.com/framegate/campaigns/uzh/query':
            return {'value': [{'uid': uid, 'name': name} for uid, name in campaigns]}
        return {'value': []}

    monkeypatch.setattr(cs, '_get_json', get_json)


def test_main_infra3d_branch_scopes_to_the_only_campaign(monkeypatch, tmp_path, capsys):
    seen = []
    _setup_infra3d(monkeypatch, tmp_path, [('c1', '2024 Zürich')], seen)
    assert cs.main(['--city-id', _CITY, '--infra3d']) == 0
    assert _output(tmp_path)['street_edge_id'].tolist() == [100]
    assert 'tenant uzh, campaign(s): c1 (2024 Zürich)' in capsys.readouterr().out
    assert all('campaign_uid%20in%20%27%28c1%29%27' in url for url in seen[1:])


def test_main_infra3d_several_campaigns_need_a_choice(monkeypatch, tmp_path, capsys):
    _setup_infra3d(monkeypatch, tmp_path, [('c1', 'a'), ('c2', 'b')])
    assert cs.main(['--city-id', _CITY, '--infra3d']) == 1
    out = capsys.readouterr().out
    assert '--campaign' in out and 'c1  a' in out and 'c2  b' in out


def test_main_infra3d_campaign_flag_selects_scope(monkeypatch, tmp_path):
    seen = []
    _setup_infra3d(monkeypatch, tmp_path, [('c1', 'a'), ('c2', 'b')], seen)
    assert cs.main(['--city-id', _CITY, '--infra3d', '--campaign', 'c2', '--campaign', 'c1']) == 0
    assert all('campaign_uid%20in%20%27%28c2%2C%20c1%29%27' in url for url in seen[1:])


def test_main_infra3d_unknown_campaign_returns_1(monkeypatch, tmp_path, capsys):
    _setup_infra3d(monkeypatch, tmp_path, [('c1', 'a')])
    assert cs.main(['--city-id', _CITY, '--infra3d', '--campaign', 'nope']) == 1
    assert 'not in this tenant: nope' in capsys.readouterr().out


def test_main_infra3d_missing_credentials_returns_1(monkeypatch):
    monkeypatch.setenv('INFRA3D_CLIENT_ID', 'dummy')
    monkeypatch.delenv('INFRA3D_CLIENT_SECRET', raising=False)
    assert cs.main(['--city-id', _CITY, '--infra3d']) == 1


def test_main_infra3d_token_failure_returns_1(monkeypatch, tmp_path):
    _setup(monkeypatch, tmp_path, [(100, 1, _LINE_60)], env_var='INFRA3D_CLIENT_ID')
    monkeypatch.setenv('INFRA3D_CLIENT_SECRET', 'dummy')
    monkeypatch.setattr(cs.requests, 'post', _infra3d_token_post(status_code=401))
    assert cs.main(['--city-id', _CITY, '--infra3d']) == 1


def test_main_unexpected_worker_error_still_finalizes_outputs(monkeypatch, tmp_path):
    _setup(monkeypatch, tmp_path, [(100, 1, _LINE_60), (200, 1, _LINE_61)])
    monkeypatch.setattr(cs.time, 'sleep', lambda *_a: None)

    def get_json(url):
        if '47.61' in url:
            raise RuntimeError('a bug, not a network error')
        return {'status': 'ZERO_RESULTS'}

    monkeypatch.setattr(cs, '_get_json', get_json)
    with pytest.raises(RuntimeError):  # not swallowed: a bug should still be loud...
        cs.main(['--city-id', _CITY, '--gsv', '--workers', '1', '--max-qps', '1000'])
    assert _output(tmp_path)['street_edge_id'].tolist() == [100]  # ...but the settled streets are written out.

def test_main_gsv_searches_one_radius_matching_explore(monkeypatch, tmp_path):
    # Every GSV request — endpoints and along-street points alike — carries the same radius, and it is the 25 m
    # Explore searches, so the scan can't call a street imagery-free that Explore would happily serve (#5091).
    _setup(monkeypatch, tmp_path, [(100, 1, _LINE_60)])
    urls = []

    def fake_get_json(url):
        urls.append(url)
        return {'status': 'ZERO_RESULTS'}

    monkeypatch.setattr(cs, '_get_json', fake_get_json)
    assert cs.main(['--city-id', _CITY, '--gsv']) == 0
    assert urls and all('&radius=25' in url for url in urls)


def test_main_search_radius_flag_reaches_every_request(monkeypatch, tmp_path):
    # The knob the 15 m / 25 m comparison in #5091 turns: it has to reach GSV's URL radius and Mapillary's bbox alike,
    # or a run would silently mix the flag's radius with the default.
    _setup(monkeypatch, tmp_path, [(100, 1, _LINE_60)])
    urls = []
    monkeypatch.setattr(cs, '_get_json', lambda url: urls.append(url) or {'status': 'ZERO_RESULTS'})
    assert cs.main(['--city-id', _CITY, '--gsv', '--search-radius-m', '15']) == 0
    assert urls and all('&radius=15' in url for url in urls)


def test_main_records_street_offsets_in_the_summary(monkeypatch, tmp_path):
    _setup(monkeypatch, tmp_path, [(200, 1, _LINE_61)])
    monkeypatch.setattr(cs, '_get_json', lambda url: _gsv_pano_north_of_query(url, 10))
    assert cs.main(['--city-id', _CITY, '--gsv', '--max-qps', '1000']) == 0
    assert _summary(tmp_path).loc[200, 'max_cross_track_m'] == pytest.approx(10, abs=1)


def test_main_refuses_to_resume_another_radius_and_leaves_the_checkpoint_intact(monkeypatch, tmp_path, capsys):
    _setup(monkeypatch, tmp_path, [(100, 1, _LINE_60)])
    monkeypatch.setattr(cs, '_get_json', lambda url: {'status': 'OK'})
    assert cs.main(['--city-id', _CITY, '--gsv', '--search-radius-m', '15']) == 0
    checkpoint = tmp_path / cs.CHECKPOINT_FILE.format(_CITY, 'gsv')
    before = checkpoint.read_text()
    assert cs.main(['--city-id', _CITY, '--gsv']) == 1
    assert 'search radius of 15 m, not 25 m' in capsys.readouterr().out
    assert checkpoint.read_text() == before


@pytest.mark.parametrize('radius', ['12.5', '0', '-25'])
def test_main_rejects_a_radius_gsv_cannot_be_asked_for(monkeypatch, tmp_path, radius):
    _setup(monkeypatch, tmp_path, [(100, 1, _LINE_60)])
    with pytest.raises(SystemExit):
        cs.main(['--city-id', _CITY, '--gsv', '--search-radius-m', radius])


def test_main_keyboard_interrupt_finalizes_and_returns_1(monkeypatch, tmp_path):
    _setup(monkeypatch, tmp_path, [(100, 1, _LINE_60)])
    monkeypatch.setattr(cs, '_get_json', lambda url: {'status': 'OK'})

    def interrupt(*_args, **_kwargs):
        raise KeyboardInterrupt()

    monkeypatch.setattr(cs, 'process_street', interrupt)
    assert cs.main(['--city-id', _CITY, '--gsv']) == 1
    assert _output(tmp_path).empty  # finalize still ran, producing an (empty) output file


# --------------------------------------------------------------------------------------------------------------------
# --sample preflight
# --------------------------------------------------------------------------------------------------------------------


def _summary_frame(rows):
    """A summary frame from rows that leave out the trailing cross-track limit (irrelevant to a preflight)."""
    return pd.DataFrame([tuple(row) + (15.0,) for row in rows], columns=cs.SUMMARY_COLUMNS)


def test_preflight_summary_aggregates_coverage_and_newest_captures():
    summary = _summary_frame([
        (1, 1, True, '2019-01-01', '2024-05-01', 3, 4.2),
        (2, 1, True, '2021-01-01', '2021-06-01', 2, 3.1),
        (3, 1, False, None, None, 0, None),
        (4, 2, True, None, None, 1, 5.0),   # covered, but the provider reports no dates (Mapillary)
    ])
    result = cs.preflight_summary(summary, n_failed=1)
    assert (result['n_streets'], result['n_covered'], result['n_failed']) == (4, 3, 1)
    assert result['pct_covered'] == pytest.approx(75)
    assert (result['oldest'], result['median'], result['newest']) == ('2021-06-01', '2021-06-01', '2024-05-01')
    assert result['years'] == {'2021': 1, '2024': 1}


def test_preflight_summary_of_nothing():
    result = cs.preflight_summary(_summary_frame([]))
    assert result['n_streets'] == 0 and result['pct_covered'] == 0.0
    assert result['oldest'] is None and result['years'] == {}


def test_collect_and_write_preflight_report(tmp_path):
    assert cs.collect_preflight_summaries(str(tmp_path)) == {}
    for provider, rows in (('gsv', [(1, 1, True, '2020-01-01', '2020-01-01', 1, 2.5),
                                    (2, 1, False, None, None, 0, None)]),
                           ('mapillary', [(1, 1, True, None, None, 4, 6.0), (2, 1, True, None, None, 2, 1.5)]),
                           ('panoramax', [])):
        provider_dir = tmp_path / 'preflight' / provider
        provider_dir.mkdir(parents=True)
        if provider != 'panoramax':  # A provider dir with no summary yet (interrupted run) is skipped.
            _summary_frame(rows).to_csv(provider_dir / 'street_imagery_summary.csv', index=False)
    pd.DataFrame({'street_edge_id': [3, 4]}).to_csv(tmp_path / 'preflight' / 'gsv' / 'failed_streets.csv',
                                                    index=False)
    summaries = cs.collect_preflight_summaries(str(tmp_path))
    assert sorted(summaries) == ['gsv', 'mapillary']
    assert summaries['gsv']['n_failed'] == 2
    report = tmp_path / 'preflight_report.md'
    cs.write_preflight_report(str(report), 'testville-wa', summaries)
    text = report.read_text()
    assert '# Imagery preflight — testville-wa' in text
    assert '| gsv | 2 | 1 (50%) | 2 | 2020-01-01 | 2020-01-01 | 2020-01-01 | 2020: 1 |' in text
    assert '| mapillary | 2 | 2 (100%) | 0 | — | — | — | — |' in text


def test_main_sample_mode_keeps_its_files_apart_and_writes_the_report(monkeypatch, tmp_path, capsys):
    _setup(monkeypatch, tmp_path, [(100, 1, _LINE_60), (200, 1, _LINE_61), (300, 2, _LINE_60)])
    monkeypatch.setattr(cs, '_get_json', lambda url: {'status': 'OK', 'date': '2023-04'})
    assert cs.main(['--city-id', _CITY, '--gsv', '--sample', '2', '--max-qps', '1000']) == 0
    preflight_dir = tmp_path / 'db' / 'onboarding' / _CITY / 'preflight' / 'gsv'
    sample = pd.read_csv(preflight_dir / 'street_imagery_summary.csv')
    assert len(sample) == 2 and sample['has_imagery'].all()
    # The full scan's files are untouched, so a later full run starts from a clean checkpoint.
    assert not (tmp_path / cs.CHECKPOINT_FILE.format(_CITY, 'gsv')).exists()
    assert not (tmp_path / cs.SUMMARY_FILE.format(_CITY)).exists()
    report = (tmp_path / cs.PREFLIGHT_REPORT.format(_CITY)).read_text()
    assert '| gsv | 2 | 2 (100%) | 0 | 2023-04-01 | 2023-04-01 | 2023-04-01 | 2023: 2 |' in report
    out = capsys.readouterr().out
    assert 'Preflight: checking a random 2 of 3 streets for GSV imagery (seed 0)' in out
    assert 'GSV: 2 of 2 sampled streets covered (100%), 0 failed' in out


def test_main_bare_sample_flag_uses_the_default_size_and_the_same_streets_per_seed(monkeypatch, tmp_path):
    _setup(monkeypatch, tmp_path, [(100, 1, _LINE_60), (200, 1, _LINE_61), (300, 2, _LINE_60)])
    monkeypatch.setattr(cs, '_get_json', lambda url: {'status': 'ZERO_RESULTS'})
    assert cs.DEFAULT_SAMPLE == 150
    assert cs.main(['--city-id', _CITY, '--gsv', '--sample', '--max-qps', '1000']) == 0
    summary_path = tmp_path / 'db' / 'onboarding' / _CITY / 'preflight' / 'gsv' / 'street_imagery_summary.csv'
    assert len(pd.read_csv(summary_path)) == 3   # a sample larger than the city is the whole city
    first = sorted(pd.read_csv(summary_path)['street_edge_id'])
    # A different sample replaces the provider's preflight rather than accumulating into it.
    assert cs.main(['--city-id', _CITY, '--gsv', '--sample', '2', '--seed', '7', '--max-qps', '1000']) == 0
    second = sorted(pd.read_csv(summary_path)['street_edge_id'])
    assert len(second) == 2 and set(second) <= set(first)


def test_main_sample_reruns_resume_the_same_sample_but_replace_a_different_one(monkeypatch, tmp_path, capsys):
    _setup(monkeypatch, tmp_path, [(100, 1, _LINE_60), (200, 1, _LINE_61), (300, 2, _LINE_60)])
    calls = []

    def fetch(url):
        calls.append(url)
        return {'status': 'ZERO_RESULTS'}

    monkeypatch.setattr(cs, '_get_json', fetch)
    assert cs.main(['--city-id', _CITY, '--gsv', '--sample', '1', '--max-qps', '1000']) == 0
    n_first = len(calls)
    summary_path = tmp_path / 'db' / 'onboarding' / _CITY / 'preflight' / 'gsv' / 'street_imagery_summary.csv'
    # Same N and seed: the settled street is resumed, nothing is fetched again.
    assert cs.main(['--city-id', _CITY, '--gsv', '--sample', '1', '--max-qps', '1000']) == 0
    assert len(calls) == n_first and len(pd.read_csv(summary_path)) == 1
    # A superset sample keeps it; a sample that leaves it out starts fresh.
    assert cs.main(['--city-id', _CITY, '--gsv', '--sample', '3', '--max-qps', '1000']) == 0
    assert len(pd.read_csv(summary_path)) == 3
    assert cs.main(['--city-id', _CITY, '--gsv', '--sample', '1', '--max-qps', '1000']) == 0
    assert len(pd.read_csv(summary_path)) == 1
    assert 'starting this sample fresh' in capsys.readouterr().out


def test_main_full_scan_checkpoints_per_provider(monkeypatch, tmp_path):
    _setup(monkeypatch, tmp_path, [(100, 1, _LINE_60)])
    monkeypatch.setenv('MAPILLARY_ACCESS_TOKEN', 'dummy')
    monkeypatch.setattr(cs, '_get_json', lambda url: {'status': 'ZERO_RESULTS'})
    assert cs.main(['--city-id', _CITY, '--gsv', '--max-qps', '1000']) == 0
    assert _output(tmp_path)['street_edge_id'].tolist() == [100]
    # Mapillary has imagery everywhere: the second provider rescans instead of resuming GSV's verdicts.
    monkeypatch.setattr(cs, '_get_json', lambda url: {'data': [{'id': '1'}]})
    assert cs.main(['--city-id', _CITY, '--mapillary', '--max-qps', '1000']) == 0
    assert _output(tmp_path).empty
    assert _summary(tmp_path).loc[100, 'has_imagery']
    city_dir = tmp_path / 'db' / 'onboarding' / _CITY
    assert (city_dir / 'streets_imagery_checkpoint_gsv.csv').exists()
    assert (city_dir / 'streets_imagery_checkpoint_mapillary.csv').exists()


def test_main_rewrites_the_failed_list_every_run(monkeypatch, tmp_path):
    _setup(monkeypatch, tmp_path, [(100, 1, _LINE_60)])
    monkeypatch.setattr(cs.time, 'sleep', lambda *_a: None)

    def boom(url):
        raise requests.exceptions.ConnectionError('down')

    monkeypatch.setattr(cs, '_get_json', boom)
    assert cs.main(['--city-id', _CITY, '--gsv', '--max-qps', '1000']) == 0
    failed_path = tmp_path / cs.FAILED_FILE.format(_CITY)
    assert pd.read_csv(failed_path)['street_edge_id'].tolist() == [100]
    monkeypatch.setattr(cs, '_get_json', lambda url: {'status': 'OK'})
    assert cs.main(['--city-id', _CITY, '--gsv', '--max-qps', '1000']) == 0
    assert failed_path.exists() and pd.read_csv(failed_path).empty
    assert pd.read_csv(failed_path).columns.tolist() == ['street_edge_id', 'region_id']


def test_main_rejects_a_non_positive_sample_and_a_malformed_city_id():
    with pytest.raises(SystemExit):
        cs.main(['--city-id', _CITY, '--gsv', '--sample', '0'])
    with pytest.raises(SystemExit):
        cs.main(['--city-id', '../etc', '--gsv'])
    assert cs.valid_city_id('newport-ky') == 'newport-ky'


# --------------------------------------------------------------------------------------------------------------------
# Cross-track limit and the per-point log (#5091 step 2)
# --------------------------------------------------------------------------------------------------------------------


@pytest.mark.parametrize('info, offset, limit, expected', [
    (cs.PanoInfo(False, None), None, 15.0, False),
    (cs.PanoInfo(True, None, 47.6, -122.3), 14.9, 15.0, True),
    (cs.PanoInfo(True, None, 47.6, -122.3), 15.0, 15.0, True),
    (cs.PanoInfo(True, None, 47.6, -122.3), 15.1, 15.0, False),
    (cs.PanoInfo(True, None, 47.6, -122.3), 80.0, None, True),
    # No position to measure, so nothing to reject it on.
    (cs.PanoInfo(True, None), None, 15.0, True),
])
def test_pano_counts(info, offset, limit, expected):
    assert cs.pano_counts(info, offset, limit) is expected


@pytest.mark.parametrize('endpoint_m, expected', [(None, False), (cs.INTERSECTION_ZONE_M, True),
                                                  (cs.INTERSECTION_ZONE_M + 0.1, False)])
def test_pano_counts_gives_an_endpoint_querys_answer_the_intersection_disc(endpoint_m, expected):
    # None is a mid-street point: held to the limit however close to an end its pano is.
    assert cs.pano_counts(cs.PanoInfo(True, None, 47.6, -122.3), 20.0, 15.0, endpoint_m) is expected


def test_endpoint_distance_m_is_the_distance_to_the_nearer_endpoint_in_any_direction():
    # _LINE_60 runs ~75 m due east from (_LAT, _LNG): 9 m north of its western end is 9 m from that end.
    assert cs.endpoint_distance_m(_LINE_60, _lat_north_of_origin(9), _LNG) == pytest.approx(9, abs=0.05)
    assert cs.endpoint_distance_m(_LINE_60, 47.60, -122.2995) == pytest.approx(37.5, abs=0.5)  # mid-street


def _run_process_limited(fetch, limit, points=None):
    return cs.process_street(_street(_LINE_60), 'GSV', fetch, 'gsv&radius=25', 'mapillary',
                             cross_track_limit_m=limit, points=points)


def test_process_street_limit_hides_a_street_seen_only_from_beside_it():
    # Every point is answered by a pano 20 m to the north: inside the radius, so imagery with no limit, but beside the
    # street rather than on it. Mid-street that fails a 15 m limit; at the two endpoints the same pano is inside the
    # intersection disc and counts, and the street is still hidden because its middle has no imagery of it.
    beside = lambda url: _gsv_pano_north_of_query(url, 20)  # noqa: E731
    assert _run_process_limited(beside, None).outcome == cs.HAS_IMAGERY
    points = []
    result = _run_process_limited(beside, 15.0, points)
    assert result.outcome == cs.NO_IMAGERY
    assert result.cross_track_limit_m == 15.0
    assert [(p.is_endpoint, p.counted) for p in points[:3]] == [(True, True), (True, True), (False, False)]
    # The rejected panos still show in the offset (it's the evidence of what the limit rejected), but their dates say
    # nothing about this street's imagery.
    assert result.max_cross_track_m == pytest.approx(20, abs=0.1)
    assert result.n_panos == 2


def test_process_street_without_a_limit_records_zero():
    result = _run_process_limited(lambda url: {'status': 'OK'}, None)
    assert result.cross_track_limit_m == 0.0


def test_process_street_logs_each_visited_point_once():
    urls, points = [], []

    def fetch(url):
        urls.append(url)
        return _gsv_pano_north_of_query(url, 3)

    result = _run_process_limited(fetch, 15.0, points)
    assert result.outcome == cs.HAS_IMAGERY
    # One row per request: the walk reuses the endpoints' answers rather than logging them again.
    assert len(points) == len(urls)
    first = points[0]
    assert (first.street_edge_id, first.lat, first.lng) == (100, 47.60, -122.300)
    assert first.has_imagery and first.counted
    assert first.point_distance_m == pytest.approx(3, abs=0.05)
    assert first.cross_track_m == pytest.approx(3, abs=0.05)
    assert first.capture_date == '2021-07-15'


def test_process_street_logs_a_point_without_imagery_with_no_position():
    points = []
    _run_process_limited(lambda url: {'status': 'ZERO_RESULTS'}, 15.0, points)
    # The two endpoints and then the walk, which on a 75 m street can't settle before its last point (#5669).
    assert len(points) > 2
    assert {(p.has_imagery, p.pano_lat, p.point_distance_m, p.cross_track_m, p.counted) for p in points} == {
        (False, None, None, None, False)}


def test_load_processed_refuses_a_checkpoint_from_another_cross_track_limit(tmp_path):
    checkpoint = tmp_path / 'cp.csv'
    _checkpoint_at(checkpoint, [cs.HAS_IMAGERY], limit_m=0.0)
    assert cs.load_processed(str(checkpoint), 25, 0.0) == {1}
    with pytest.raises(cs.CheckpointMismatchError, match='cross-track limit of 0 m, not 15 m'):
        cs.load_processed(str(checkpoint), 25, 15.0)


def test_append_point_log_writes_header_then_appends(tmp_path):
    log = str(tmp_path / 'points.csv')
    record = cs.PointRecord(1, 47.6, -122.3, False, True, 47.6001, -122.3, 11.1, 11.1, None, True, '2021-07-15', 25.0,
                            15.0)
    cs.append_point_log([record], log)
    cs.append_point_log([record._replace(street_edge_id=2), record._replace(street_edge_id=3)], log)
    written = pd.read_csv(log)
    assert list(written.columns) == cs.POINT_COLUMNS
    assert written['street_edge_id'].tolist() == [1, 2, 3]


def test_main_applies_the_default_limit_to_gsv(monkeypatch, tmp_path):
    _setup(monkeypatch, tmp_path, [(200, 1, _LINE_61)])
    off_by = cs.DEFAULT_CROSS_TRACK_LIMIT_M + 3
    monkeypatch.setattr(cs, '_get_json', lambda url: _gsv_pano_north_of_query(url, off_by))
    assert cs.main(['--city-id', _CITY, '--gsv', '--max-qps', '1000']) == 0
    assert _output(tmp_path)['street_edge_id'].tolist() == [200]
    checkpoint = pd.read_csv(tmp_path / cs.CHECKPOINT_FILE.format(_CITY, 'gsv'))
    assert checkpoint['cross_track_limit_m'].tolist() == [cs.DEFAULT_CROSS_TRACK_LIMIT_M]


def test_main_limit_of_zero_turns_it_off(monkeypatch, tmp_path):
    _setup(monkeypatch, tmp_path, [(200, 1, _LINE_61)])
    monkeypatch.setattr(cs, '_get_json', lambda url: _gsv_pano_north_of_query(url, 20))
    assert cs.main(['--city-id', _CITY, '--gsv', '--max-cross-track-m', '0', '--max-qps', '1000']) == 0
    assert _output(tmp_path).empty


@pytest.mark.parametrize('off_by, hidden', [(cs.DEFAULT_CROSS_TRACK_LIMIT_M + 5, []),
                                            (cs.ON_STREET_MAX_DISTANCE_M + 5, [100])])
def test_main_holds_other_providers_to_explores_on_street_bound(monkeypatch, tmp_path, off_by, hidden):
    # Past GSV's limit a Mapillary pano still counts; past the distance Explore's walk would stand on it, it doesn't.
    _setup(monkeypatch, tmp_path, [(100, 1, _LINE_60)], env_var='MAPILLARY_ACCESS_TOKEN')
    monkeypatch.setattr(cs, '_get_json', lambda url: {'data': [_image_near(url, off_by)]})
    assert cs.main(['--city-id', _CITY, '--mapillary', '--max-qps', '1000']) == 0
    assert _output(tmp_path)['street_edge_id'].tolist() == hidden
    checkpoint = pd.read_csv(tmp_path / cs.CHECKPOINT_FILE.format(_CITY, 'mapillary'))
    assert checkpoint['cross_track_limit_m'].tolist() == [cs.ON_STREET_MAX_DISTANCE_M]


def test_main_rejects_a_negative_limit():
    with pytest.raises(SystemExit):
        cs.main(['--city-id', _CITY, '--gsv', '--max-cross-track-m', '-1'])


def test_main_point_log_records_settled_streets_only(monkeypatch, tmp_path):
    _setup(monkeypatch, tmp_path, [(100, 1, _LINE_60), (200, 1, _LINE_61)])
    monkeypatch.setattr(cs.time, 'sleep', lambda *_a: None)

    def fetch(url):
        if '47.6,' in url:  # Street 100 never answers, so it fails, and its partial walk is not logged.
            raise requests.exceptions.ConnectionError('down')
        return _gsv_pano_north_of_query(url, 2)

    monkeypatch.setattr(cs, '_get_json', fetch)
    assert cs.main(['--city-id', _CITY, '--gsv', '--point-log', '--max-qps', '1000']) == 0
    log = pd.read_csv(tmp_path / cs.POINT_LOG_FILE.format(_CITY, 'gsv'))
    assert set(log['street_edge_id']) == {200}
    assert log['counted'].all()


# --------------------------------------------------------------------------------------------------------------------
# Street geometry the cross-track test has to get right
# --------------------------------------------------------------------------------------------------------------------


def _offset(lat, lng, east_m=0.0, north_m=0.0):
    """(lng, lat) of the point east_m east and north_m north of (lat, lng), for building streets in metres."""
    point = GeoPoint(lat, lng)
    if east_m:
        point = geodesic(meters=abs(east_m)).destination(point, bearing=90 if east_m > 0 else 270)
    if north_m:
        point = geodesic(meters=abs(north_m)).destination(point, bearing=0 if north_m > 0 else 180)
    return point.longitude, point.latitude


# An L-shaped street: 40 m east from the origin, then 40 m north. Its corner is a real vertex.
_CORNER = _offset(_LAT, _LNG, east_m=40)
_L_STREET = LineString([(_LNG, _LAT), _CORNER, _offset(_LAT, _LNG, east_m=40, north_m=40)])


def test_cross_track_m_follows_every_segment_of_a_bent_street():
    # Beside the second leg, 6 m east of it: its nearest point is on that leg, not on the first.
    lng, lat = _offset(_LAT, _LNG, east_m=46, north_m=20)
    assert cs.cross_track_m(_L_STREET, lat, lng) == pytest.approx(6, abs=0.1)
    corner_lng, corner_lat = _CORNER
    assert cs.cross_track_m(_L_STREET, corner_lat, corner_lng) == pytest.approx(0, abs=0.01)


def test_the_resampled_line_cuts_the_corner_the_stored_one_keeps():
    # Why distances are measured from the stored geometry: redistribute_vertices' chords miss the real corner.
    corner_lng, corner_lat = _CORNER
    assert cs.cross_track_m(cs.redistribute_vertices(_L_STREET), corner_lat, corner_lng) > 1


def test_cross_track_m_past_an_end_does_not_depend_on_the_last_segments_direction():
    # A street whose last 3 m jogs north: a pano 20 m past its eastern end reads 20 m from that end either way.
    straight = LineString([(_LNG, _LAT), _offset(_LAT, _LNG, east_m=60)])
    jogged = LineString([(_LNG, _LAT), _offset(_LAT, _LNG, east_m=57), _offset(_LAT, _LNG, east_m=60, north_m=3)])
    for street in (straight, jogged):
        end_lng, end_lat = street.coords[-1]
        lng, lat = _offset(end_lat, end_lng, east_m=20)
        assert cs.cross_track_m(street, lat, lng) == pytest.approx(20, abs=0.1)


def _gsv_pano_at(lng, lat):
    return {'status': 'OK', 'date': '2021-07-15', 'location': {'lat': lat, 'lng': lng}}


def test_process_street_measures_a_bend_from_the_stored_geometry():
    # Every point is answered by the pano on the real corner: 0 m off the street, but metres off the resampled chord,
    # so it counts under even a 0.5 m limit. One pano covers 10 m either side of the corner, not the 80 m street.
    points = []
    result = cs.process_street(_street(_L_STREET), 'GSV', lambda url: _gsv_pano_at(*_CORNER), 'gsv&radius=25',
                               'mapillary', cross_track_limit_m=0.5, points=points)
    assert all(p.counted for p in points)
    assert result.max_cross_track_m == pytest.approx(0, abs=0.01)
    assert result.outcome == cs.NO_IMAGERY


def test_process_street_counts_a_pano_on_the_crossing_street_at_an_endpoint():
    # The eastern end's nearest pano is up the crossing street, over the limit but inside the intersection zone; the
    # rest of the street has on-street imagery. Without the zone that one endpoint would tighten the verdict.
    east = _LINE_60.coords[-1]
    crossing_lng, crossing_lat = _offset(east[1], east[0], north_m=cs.INTERSECTION_ZONE_M - 1)

    def fetch(url):
        lat, lng = (float(v) for v in url.split('&location=')[1].split(','))
        if math.isclose(lng, east[0]) and math.isclose(lat, east[1]):
            return _gsv_pano_at(crossing_lng, crossing_lat)
        return _gsv_pano_north_of_query(url, 1)

    points = []
    result = cs.process_street(_street(_LINE_60), 'GSV', fetch, 'gsv&radius=25', 'mapillary',
                               cross_track_limit_m=cs.INTERSECTION_ZONE_M - 2, points=points)
    assert result.outcome == cs.HAS_IMAGERY
    assert points[1].is_endpoint and points[1].counted
    assert points[1].endpoint_distance_m == pytest.approx(cs.INTERSECTION_ZONE_M - 1, abs=0.05)


def test_process_street_holds_a_short_street_to_the_limit_away_from_its_ends():
    # An 18 m street seen only from a pano 24 m off its middle: within the search radius of the street, but 25.6 m from
    # either endpoint, so outside the intersection discs too. The whole street is near its ends; the pano is not.
    short = LineString([(_LNG, _LAT), _offset(_LAT, _LNG, east_m=18)])
    beside = _offset(_LAT, _LNG, east_m=9, north_m=24)
    result = cs.process_street(_street(short), 'GSV', lambda url: _gsv_pano_at(*beside), 'gsv&radius=25',
                               'mapillary', cross_track_limit_m=15.0)
    assert result.outcome == cs.NO_IMAGERY
    assert cs.process_street(_street(short), 'GSV', lambda url: _gsv_pano_at(*beside), 'gsv&radius=25',
                             'mapillary').outcome == cs.HAS_IMAGERY


def test_process_street_holds_a_mid_street_point_to_the_limit_even_beside_an_end():
    # A pano beside the street 5 m in from its eastern end, 18 m off: a mid-street query answered with it is held to
    # the limit even though it is inside the eastern endpoint's disc -- the disc belongs to the endpoint's own answer.
    east_lng, east_lat = _LINE_60.coords[-1]
    beside = _offset(east_lat, east_lng, east_m=-5, north_m=18)
    points = []

    def fetch(url):
        lat, lng = (float(v) for v in url.split('&location=')[1].split(','))
        is_endpoint = any(math.isclose(lng, x) and math.isclose(lat, y) for x, y in (_LINE_60.coords[0],
                                                                                   _LINE_60.coords[-1]))
        return _gsv_pano_north_of_query(url, 1) if is_endpoint else _gsv_pano_at(*beside)

    cs.process_street(_street(_LINE_60), 'GSV', fetch, 'gsv&radius=25', 'mapillary', cross_track_limit_m=15.0,
                      points=points)
    mid = [p for p in points if not p.is_endpoint and p.pano_lat == beside[1]]
    assert mid and not any(p.counted for p in mid)


# --------------------------------------------------------------------------------------------------------------------
# The point log across runs
# --------------------------------------------------------------------------------------------------------------------


def _point_log(tmp_path):
    return tmp_path / cs.POINT_LOG_FILE.format(_CITY, 'gsv')


def test_main_fresh_scan_replaces_an_old_point_log(monkeypatch, tmp_path):
    _setup(monkeypatch, tmp_path, [(200, 1, _LINE_61)])
    monkeypatch.setattr(cs, '_get_json', lambda url: _gsv_pano_north_of_query(url, 2))
    assert cs.main(['--city-id', _CITY, '--gsv', '--point-log', '--max-qps', '1000']) == 0
    first = pd.read_csv(_point_log(tmp_path))
    # The README's recipe for a rerun at another limit: move the checkpoint aside, keep everything else.
    (tmp_path / cs.CHECKPOINT_FILE.format(_CITY, 'gsv')).unlink()
    assert cs.main(['--city-id', _CITY, '--gsv', '--point-log', '--max-cross-track-m', '0', '--max-qps', '1000']) == 0
    second = pd.read_csv(_point_log(tmp_path))
    assert len(second) == len(first)
    assert second['cross_track_limit_m'].tolist() == [0.0] * len(second)


def test_main_resume_keeps_only_the_settled_streets_rows(monkeypatch, tmp_path):
    _setup(monkeypatch, tmp_path, [(100, 1, _LINE_60), (200, 1, _LINE_61)])
    monkeypatch.setattr(cs, '_get_json', lambda url: _gsv_pano_north_of_query(url, 2))
    assert cs.main(['--city-id', _CITY, '--gsv', '--point-log', '--max-qps', '1000']) == 0
    # Simulate a crash after street 200's rows were logged but before its checkpoint row was written.
    checkpoint = tmp_path / cs.CHECKPOINT_FILE.format(_CITY, 'gsv')
    rows = pd.read_csv(checkpoint)
    rows[rows['street_edge_id'] == 100].to_csv(checkpoint, index=False)
    assert cs.main(['--city-id', _CITY, '--gsv', '--point-log', '--max-qps', '1000']) == 0
    log = pd.read_csv(_point_log(tmp_path))
    per_street = log.groupby('street_edge_id').size()
    assert per_street[200] == per_street[100]  # Street 200 was logged once, not twice.


def test_main_refuses_to_resume_into_a_point_log_it_never_started(monkeypatch, tmp_path, capsys):
    _setup(monkeypatch, tmp_path, [(100, 1, _LINE_60)])
    monkeypatch.setattr(cs, '_get_json', lambda url: _gsv_pano_north_of_query(url, 2))
    assert cs.main(['--city-id', _CITY, '--gsv', '--max-qps', '1000']) == 0
    assert cs.main(['--city-id', _CITY, '--gsv', '--point-log', '--max-qps', '1000']) == 1
    assert 'has to be on from the start of a scan' in capsys.readouterr().out


def test_main_refuses_a_point_log_with_a_gap_from_a_resume_without_the_flag(monkeypatch, tmp_path, capsys):
    _setup(monkeypatch, tmp_path, [(100, 1, _LINE_60), (200, 1, _LINE_61)])
    monkeypatch.setattr(cs, '_get_json', lambda url: _gsv_pano_north_of_query(url, 2))
    assert cs.main(['--city-id', _CITY, '--gsv', '--point-log', '--max-qps', '1000']) == 0
    # Drop street 200's rows, as if an interrupted logged run had been resumed without --point-log.
    log = pd.read_csv(_point_log(tmp_path))
    log[log['street_edge_id'] == 100].to_csv(_point_log(tmp_path), index=False)
    assert cs.main(['--city-id', _CITY, '--gsv', '--point-log', '--max-qps', '1000']) == 1
    assert 'has no rows for 1 streets' in capsys.readouterr().out
    assert not os.path.exists(str(_point_log(tmp_path)) + '.tmp')


def test_prepare_point_log_refuses_a_log_from_other_settings(tmp_path):
    log = str(tmp_path / 'points.csv')
    record = cs.PointRecord(1, 47.6, -122.3, False, True, 47.6001, -122.3, 11.1, 11.1, None, True, '2021-07-15', 25.0,
                            15.0)
    cs.append_point_log([record], log)
    cs.prepare_point_log(log, {1}, 25.0, 15.0)  # Same settings: resumable.
    with pytest.raises(cs.CheckpointMismatchError, match='other settings'):
        cs.prepare_point_log(log, {1}, 25.0, 12.0)
    pd.DataFrame({'street_edge_id': [1]}).to_csv(log, index=False)
    with pytest.raises(cs.CheckpointMismatchError, match='other settings'):
        cs.prepare_point_log(log, {1}, 25.0, 15.0)


@pytest.mark.parametrize('flags', [['--mapillary', '--max-cross-track-m', '10'],
                                   ['--gsv', '--max-cross-track-m', 'nan'],
                                   ['--gsv', '--max-cross-track-m', 'inf']])
def test_main_rejects_a_limit_it_cannot_apply(monkeypatch, flags):
    monkeypatch.setenv('MAPILLARY_ACCESS_TOKEN', 'dummy')
    with pytest.raises(SystemExit):
        cs.main(['--city-id', _CITY, *flags])
