/**
 * Tests for the neighborhood hover card (#6152): `regionProfile` (frontend/js/access-score/AccessScoreRegionProfile.js),
 * what the tool says about a neighborhood, and `regionCardHtml` (AccessScoreRegionCard.js), how the card prints it.
 * The model is the real one, on streets cloned from the parity fixture, so the states and ranks come from the same
 * roll-up the map colors by.
 */

import {FIXTURE, RAMP, stubI18next} from './support/accessScoreDockHarness.js';
import {loadModules} from './loader.js';

const NO_INTERSECTIONS = {type: 'FeatureCollection', features: []};
const GOOD = FIXTURE.streets[1]; // one good curb ramp
const BAD = FIXTURE.streets[2]; // a bad curb ramp: a lower score

/** A street feature in the API's shape. */
function street(c, id, extra = {}) {
  return {
    type: 'Feature',
    geometry: null,
    properties: {
      street_edge_id: id, region_id: 1, audit_count: 1, length_meters: 100, severity_counts: c.severity_counts,
      tag_adjustments: c.tag_adjustments, cluster_counts: c.cluster_counts, ...extra,
    },
  };
}

/** A slope that the engine's defaults count in full. */
const STEEP = {
  mean_grade: 0.2, max_grade: 0.3, net_grade: 0.2, meters_over_5pct: 100, meters_over_8pct: 100,
  grade_confidence: 'high', grade_quality: 'measured', dem_source: 'fixture',
};

describe('regionProfile and regionCardHtml', () => {
  let AccessScoreModel;
  let regionProfile;
  let regionCardHtml;
  let scoreStripHtml;

  beforeAll(async () => {
    stubI18next();
    RAMP.forEach((hex, i) => document.documentElement.style.setProperty(`--color-score-ramp-${i + 1}`, hex));
    ({AccessScoreModel, regionProfile, regionCardHtml, scoreStripHtml} = await loadModules(
      'frontend/js/access-score/AccessScoreModel.js',
      'frontend/js/access-score/AccessScoreRegionProfile.js',
      'frontend/js/access-score/AccessScoreRegionCard.js',
    ));
  });

  /**
   * Three scored neighborhoods (1 best, 3 worst), one under the floor with a street explored, one past the floor
   * with no score, and one never explored.
   */
  function city(config = FIXTURE.config) {
    const features = [
      street(GOOD, 1, {region_id: 1}),
      street(GOOD, 2, {region_id: 2}), street(BAD, 3, {region_id: 2}),
      street(BAD, 4, {region_id: 3}),
      street(BAD, 5, {region_id: 4}), street(GOOD, 6, {region_id: 4, audit_count: 0}),
      street(GOOD, 7, {region_id: 5, audit_count: 0}),
      street(GOOD, 8, {region_id: 6, audit_count: 0}), street(GOOD, 9, {region_id: 6, audit_count: 0}),
    ];
    const regions = [
      {region_id: 1, name: 'Best', rate: 1, total_distance_m: 100},
      {region_id: 2, name: 'Middle', rate: 1, total_distance_m: 200},
      {region_id: 3, name: 'Worst', rate: 1, total_distance_m: 100},
      {region_id: 4, name: 'Thin', rate: 0.3, total_distance_m: 200},
      {region_id: 5, name: 'Stranded', rate: 0.9, total_distance_m: 100},
      {region_id: 6, name: 'Blank', rate: 0, total_distance_m: 2500},
    ];
    return new AccessScoreModel(config, {type: 'FeatureCollection', features}, NO_INTERSECTIONS, regions);
  }

  /** The card as a DOM, and its pairs as `[label, value]` text. */
  function card(html) {
    const root = document.createElement('div');
    root.innerHTML = html;
    const dts = [...root.querySelectorAll('dt')].map((el) => el.textContent);
    const dds = [...root.querySelectorAll('dd')].map((el) => el.textContent);
    return {root, pairs: dts.map((dt, i) => [dt, dds[i]])};
  }

  test('the four states, and rank, count and median for a scored one', () => {
    const model = city();
    const state = (id) => regionProfile(model, id).state;
    expect([1, 2, 3, 4, 5, 6].map(state)).toEqual(['scored', 'scored', 'scored', 'unscored', 'noScore', 'unexplored']);
    expect(regionProfile(model, 99)).toBeNull();

    const middle = regionProfile(model, 2);
    expect([middle.rank, middle.count]).toEqual([2, 3]);
    expect(middle.median).toBeCloseTo(model.explainRegion(2).score, 12);
    expect(middle.scores).toHaveLength(3);
    expect(middle.scores).toEqual([...middle.scores].sort((a, b) => a - b));
    expect(middle.better).toEqual({regionId: 1, name: 'Best', rank: 1, score: model.explainRegion(1).score});
    expect(middle.worse).toEqual({regionId: 3, name: 'Worst', rank: 3, score: model.explainRegion(3).score});
    // The ends have one neighbor each.
    expect(regionProfile(model, 1).better).toBeNull();
    expect(regionProfile(model, 3).worse).toBeNull();
    // Unscored neighborhoods have no rank and no neighbors, though the count and median still describe the city.
    const thin = regionProfile(model, 4);
    expect([thin.rank, thin.better, thin.worse, thin.score]).toEqual([null, null, null, null]);
    expect([thin.percent, thin.floorPercent, thin.streetCount, thin.exploredStreetCount]).toEqual([30, 80, 2, 1]);
  });

  test('an unscored neighborhood has no typical values and no standout, but keeps its drag so far', () => {
    const thin = regionProfile(city(), 4);
    expect(thin.drivers.length).toBeGreaterThan(0);
    expect(thin.drivers.every((d) => d.typical === null)).toBe(true);
    expect(thin.standout).toBeNull();
    expect(thin.lowers.key).toBe('CurbRamp');
    // A scored one is read against the median neighborhood.
    const best = regionProfile(city(), 1);
    expect(best.drivers.find((d) => d.key === 'CurbRamp').typical).not.toBeNull();
  });

  test('grade is a driver, and the one that lowers the score most when it is the largest drag', () => {
    const model = new AccessScoreModel(FIXTURE.config, {type: 'FeatureCollection', features: [
      street(GOOD, 1, STEEP), street(GOOD, 2, STEEP),
    ]}, NO_INTERSECTIONS, [{region_id: 1, name: 'Hill', rate: 1}]);
    const p = regionProfile(model, 1);
    expect(p.drivers[0].key).toBe('grade');
    expect(p.drivers[0].value).toBeCloseTo(-FIXTURE.config.grade_scoring.defaults.weight, 12);
    expect(p.lowers.key).toBe('grade');
    expect(p.raises.key).toBe('CurbRamp');
    // A city of one neighborhood has nothing to rank it against.
    expect([p.single, p.rank, p.better, p.worse]).toEqual([true, null, null, null]);
    expect(card(regionCardHtml(p)).root.querySelector('.acs-strip')).toBeNull();
    expect(card(regionCardHtml(p)).root.querySelector('.acs-card__rank')).toBeNull();
  });

  test('the scored card is pairs and a strip, with no model units in it', () => {
    const {root, pairs} = card(regionCardHtml(regionProfile(city(), 1)));
    expect(root.querySelector('.acs-card__score').textContent).toMatch(/^\d+\.\d$/);
    expect(root.querySelector('.acs-card__rank').textContent).toBe('card-rank rank=1 count=3');
    expect(pairs.map(([label]) => label)).toEqual(['card-raises', 'card-explored']);
    expect(pairs[1][1]).toBe('100%');
    expect(card(regionCardHtml(regionProfile(city(), 3))).pairs.map(([label]) => label))
      .toEqual(['card-lowers', 'card-explored']);
    // A signed two-decimal number is a model unit: the card speaks in places and names instead.
    expect(root.textContent).not.toMatch(/[+−-]\d\.\d\d/);
    const strip = root.querySelector('.acs-strip');
    expect(strip.getAttribute('role')).toBe('img');
    expect(strip.querySelectorAll('.acs-strip__tick')).toHaveLength(3);
    expect(strip.querySelector('.acs-strip__median')).not.toBeNull();
    expect(strip.getAttribute('aria-label')).toMatch(/^strip-label name=Best .* rank=1 count=3 /);
    expect(root.querySelector('.acs-tooltip__hint').textContent).toBe('click-for-details');
    expect(root.querySelector('.acs-card__stamp')).toBeNull();
    expect(card(regionCardHtml(regionProfile(city(), 2), {customWeights: true})).root
      .querySelector('.acs-card__stamp').textContent).toBe('custom-weights');
  });

  test('an unscored card reads the floor from the config, not a constant', () => {
    const model = city({...FIXTURE.config, min_region_completion: 0.6});
    const {root, pairs} = card(regionCardHtml(regionProfile(model, 4)));
    expect(root.querySelector('.acs-card__state').textContent).toBe('not-scored');
    expect(pairs.slice(0, 2)).toEqual([['card-explored', '30% · card-to-go count=1'], ['card-scored-at', '60%']]);
    expect(pairs[2][0]).toBe('card-drag-so-far');
    expect(root.querySelector('.acs-card__progress-floor').style.left).toBe('60%');
    expect(root.querySelector('.acs-tooltip__hint').textContent).toBe('card-help-hint');
  });

  test('a stranded and an unexplored card', () => {
    const model = city();
    const stranded = card(regionCardHtml(regionProfile(model, 5)));
    expect(stranded.root.querySelector('.acs-card__progress')).toBeNull();
    expect(stranded.pairs).toEqual([['card-explored', '90%']]);
    const blank = card(regionCardHtml(regionProfile(model, 6), {hint: false}));
    expect(blank.root.querySelector('.acs-card__state').textContent).toBe('not-explored');
    expect(blank.pairs[0][0]).toBe('card-streets');
    expect(blank.pairs[0][1]).toMatch(/^2 · length-large km=2.5$/);
    expect(blank.root.querySelector('.acs-tooltip__hint')).toBeNull();
  });

  test('a name with markup is printed as text', () => {
    const model = new AccessScoreModel(FIXTURE.config, {type: 'FeatureCollection', features: [street(GOOD, 1)]},
      NO_INTERSECTIONS, [{region_id: 1, name: '<img src=x onerror=alert(1)>', rate: 1}]);
    const {root} = card(regionCardHtml(regionProfile(model, 1)));
    expect(root.querySelector('img')).toBeNull();
    expect(root.querySelector('strong').textContent).toBe('<img src=x onerror=alert(1)>');
  });

  test('colored by grade, the card leads with the grade line and keeps the score as a pair', () => {
    const p = regionProfile(city(), 2);
    p.grade = {lengthM: 200, gradedLengthM: 150, coverage: 0.75, over5Share: 0.4, over8Share: 0.1,
      steepestGrade: 0.12, sufficient: true};
    const {root, pairs} = card(regionCardHtml(p, {showingGrade: true, walkingLimit: 0.05}));
    expect(root.querySelector('.acs-card__lead').textContent).toMatch(/^grade-share-tooltip /);
    expect(root.querySelector('.acs-card__headline')).toBeNull();
    expect(pairs[0][0]).toBe('card-score');
    expect(pairs.map(([label]) => label)).toEqual(expect.arrayContaining(['card-grade-steepest',
      'card-grade-measured']));
    p.grade = {...p.grade, sufficient: false};
    expect(card(regionCardHtml(p, {showingGrade: true, walkingLimit: 0.05})).root
      .querySelector('.acs-card__lead').textContent).toMatch(/^grade-share-insufficient /);
  });

  test('the strip is empty for anything but a scored profile', () => {
    expect(scoreStripHtml(regionProfile(city(), 4))).toBe('');
  });
});
