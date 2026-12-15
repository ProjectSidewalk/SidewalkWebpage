/**
 * Tests for the AccessScore text helpers (frontend/js/access-score/AccessScoreText.js): `effectText`, the one
 * sentence for what a cluster does to the score, which the dot's tooltip, the cluster sheet, the panel's tiles and
 * pins and the crossing card all share (#5748). A block cluster's number is its street's, a corner cluster's its
 * crossing's, and a pooled type's clusters each carry "part of" the street's one term.
 */

import {stubI18next} from './support/accessScoreDockHarness.js';
import {loadModules} from './loader.js';

describe('AccessScoreText hopLinksHtml', () => {
  let hopLinksHtml;

  beforeAll(async () => {
    stubI18next();
    ({hopLinksHtml} = await loadModules('frontend/js/access-score/AccessScoreText.js'));
  });

  const hops = (...args) => {
    const root = document.createElement('div');
    root.innerHTML = hopLinksHtml(...args);
    return [...root.querySelectorAll('a')].map((a) => [a.dataset.acsHop, a.getAttribute('href'),
      a.classList.contains('button--primary')]);
  };

  test('offers Explore alone, or second to the report on a card that names one (#6046)', () => {
    const explore = ['ExploreHere', '/explore?lat=40.80000&lng=-74.00000'];
    expect(hops({lat: 40.8, lng: -74})).toEqual([[...explore, true]]);
    expect(hops({lat: 40.8, lng: -74}, '/report/neighborhood/3?w=CurbRamp%3A0&gs=w%3A0'))
      .toEqual([['OpenReport_value=popup', '/report/neighborhood/3?w=CurbRamp%3A0&gs=w%3A0', true],
        [...explore, false]]);
  });
});

describe('AccessScoreText syncCityReportLinks', () => {
  let syncCityReportLinks;

  beforeAll(async () => {
    stubI18next();
    ({syncCityReportLinks} = await loadModules('frontend/js/access-score/AccessScoreText.js'));
  });

  test('keeps each link\'s path, carries the query, and names the standard weights only while they differ (#6046)', () => {
    const root = document.createElement('div');
    // A path no code could guess, since the view is what names it.
    root.innerHTML = `<a href="/the/views/path" data-acs-city-report="city-report">City Report</a>
      <p><a href="/the/views/path" data-acs-city-report="rank-city-report">Compare in the City Report</a></p>
      <a href="/elsewhere">Elsewhere</a>`;
    const links = () => [...root.querySelectorAll('a')].map((a) => [a.pathname + a.search, a.textContent]);

    syncCityReportLinks(root, {search: '', standard: false});
    expect(links()).toEqual([['/the/views/path', 'city-report'], ['/the/views/path', 'rank-city-report'],
      ['/elsewhere', 'Elsewhere']]);
    syncCityReportLinks(root, {search: '?gs=w%3A0', standard: true});
    expect(links()).toEqual([['/the/views/path?gs=w%3A0', 'city-report-standard'],
      ['/the/views/path?gs=w%3A0', 'city-report-standard'], ['/elsewhere', 'Elsewhere']]);
    syncCityReportLinks(root, {search: '', standard: false});
    expect(links()).toEqual([['/the/views/path', 'city-report'], ['/the/views/path', 'rank-city-report'],
      ['/elsewhere', 'Elsewhere']]);
  });
});

describe('AccessScoreText effectText', () => {
  let effectText;

  beforeAll(async () => {
    stubI18next();
    ({effectText} = await loadModules('frontend/js/access-score/AccessScoreText.js'));
  });

  test('says the street, the crossing or the pooled share, with the signed figure', () => {
    expect(effectText({label_type: 'CurbRamp', intersection_id: null}, {term: 0.75, pooled: false}))
      .toBe('cluster-effect type=curb-ramp value=+0.75');
    expect(effectText({label_type: 'CurbRamp', intersection_id: 7}, {term: -1, pooled: false}))
      .toBe('crossing-effect type=curb-ramp value=−1.00');
    expect(effectText({label_type: 'NoSidewalk'}, {term: -3, pooled: true, count: 5}))
      .toBe('cluster-effect type=no-sidewalk value=panel-effect-pooled value=−3.00');
    expect(effectText({label_type: 'Signal', intersection_id: null}, {term: 0, pooled: false}))
      .toBe('cluster-effect type=signal value=+0.00');
  });
});
