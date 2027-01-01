/**
 * Tests for the neighborhood panel (frontend/js/access-score/AccessScoreRegionPanel.js, #6152): what a click on a
 * neighborhood opens in the AccessScore tool. The calls to action follow the neighborhood's state; a reweighting
 * rewrites the figures but keeps the pin and the photos; a pressed driver row keeps the photos and the map's dots to
 * one type; the rank steps keep focus on themselves; and a city of one neighborhood shows nothing to rank against.
 * The model is the real one, on streets cloned from the parity fixture.
 */

import {FIXTURE, RAMP, stubFetch, stubI18next} from './support/accessScoreDockHarness.js';
import {loadModules} from './loader.js';

const NO_INTERSECTIONS = {type: 'FeatureCollection', features: []};
const GOOD = FIXTURE.streets[1]; // one good curb ramp
const BAD = FIXTURE.streets[2]; // a bad curb ramp: a lower score

/** A flushed microtask queue, for the photo strip's fetch chain. */
const settle = async () => {
  for (let i = 0; i < 80; i++) await Promise.resolve();
};

/** The panel's markup, with the ids the shell reads (mirrors app/views/apps/accessScore.scala.html). */
const PANEL_HTML = `
  <div id="acs-map-holder">
    <aside id="acs-panel" class="acs-panel" aria-labelledby="acs-panel-title" hidden>
      <div class="acs-panel__head">
        <div class="acs-panel__titles">
          <p class="acs-panel__eyebrow" id="acs-panel-eyebrow" hidden></p>
          <h2 class="acs-panel__title" id="acs-panel-title" tabindex="-1"></h2>
          <p class="acs-panel__meta" id="acs-panel-meta"></p>
        </div>
        <div class="acs-panel__actions" id="acs-panel-actions"></div>
        <button type="button" id="acs-panel-close" class="acs-panel__close" aria-label="Close"></button>
      </div>
      <p class="sr-only" id="acs-panel-status" role="status"></p>
      <div class="acs-panel__body" id="acs-panel-body"></div>
    </aside>
  </div>`;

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

/** A slope steep enough for the engine's defaults to count it, measured along the whole street. */
const STEEP = {
  mean_grade: 0.2, max_grade: 0.3, net_grade: 0.2, meters_over_5pct: 100, meters_over_8pct: 100,
  grade_confidence: 'high', grade_quality: 'measured', dem_source: 'fixture',
};

describe('AccessScoreRegionPanel', () => {
  let AccessScoreModel;
  let AccessScorePanelShell;
  let AccessScoreRegionPanel;
  let AccessScoreClusterFeed;
  let root;
  let map;
  let callbacks;

  beforeAll(async () => {
    stubI18next();
    RAMP.forEach((hex, i) => document.documentElement.style.setProperty(`--color-score-ramp-${i + 1}`, hex));
    ({AccessScoreModel, AccessScorePanelShell, AccessScoreRegionPanel, AccessScoreClusterFeed} = await loadModules(
      'frontend/js/common/scoreRamp.js', 'frontend/js/common/LabelMiniCard.js',
      'frontend/js/access-score/AccessScoreModel.js', 'frontend/js/access-score/AccessScoreClusterFeed.js',
      'frontend/js/access-score/AccessScorePanelShell.js', 'frontend/js/access-score/AccessScoreRegionPanel.js',
    ));
  });

  beforeEach(() => {
    document.body.innerHTML = PANEL_HTML;
    root = document.getElementById('acs-panel');
    Object.defineProperty(root, 'offsetWidth', {value: 400, configurable: true});
    const canvas = document.createElement('div');
    canvas.tabIndex = 0;
    document.body.appendChild(canvas);
    map = {
      getPadding: () => ({left: 0, top: 0, right: 0, bottom: 0}),
      easeTo: vi.fn(),
      getContainer: () => ({clientWidth: 1000}),
      project: vi.fn(() => ({x: 100, y: 100})),
      getCanvas: () => canvas,
    };
    callbacks = {
      onOpenLabel: vi.fn(), onStep: vi.fn(), onOpenStreet: vi.fn(), onOnlyType: vi.fn(), log: vi.fn(),
      reportHref: vi.fn((id) => `/report/neighborhood/${id}`), drawing: vi.fn(() => ({})),
    };
  });

  /**
   * Three scored neighborhoods (1 best, 3 worst; 2's curb ramps lift it on balance), one under the floor with a street explored, one past the floor
   * with no score, and one never explored.
   */
  function city(config = FIXTURE.config, steep = {}) {
    const features = [
      street(GOOD, 1, {region_id: 1}),
      street(GOOD, 2, {region_id: 2, ...steep}), street(BAD, 3, {region_id: 2}), street(GOOD, 10, {region_id: 2}),
      street(BAD, 4, {region_id: 3}),
      street(BAD, 5, {region_id: 4}), street(GOOD, 6, {region_id: 4, audit_count: 0}),
      street(GOOD, 7, {region_id: 5, audit_count: 0}),
      street(GOOD, 8, {region_id: 6, audit_count: 0}), street(GOOD, 9, {region_id: 6, audit_count: 0}),
    ];
    const regions = [
      {region_id: 1, name: 'Best', rate: 1, total_distance_m: 100},
      {region_id: 2, name: 'Middle <b>', rate: 1, total_distance_m: 200},
      {region_id: 3, name: 'Worst', rate: 1, total_distance_m: 100},
      {region_id: 4, name: 'Thin', rate: 0.3, total_distance_m: 200},
      {region_id: 5, name: 'Stranded', rate: 0.9, total_distance_m: 100},
      {region_id: 6, name: 'Blank', rate: 0, total_distance_m: 2500},
    ];
    return new AccessScoreModel(config, {type: 'FeatureCollection', features}, NO_INTERSECTIONS, regions);
  }

  /** A panel in its own shell over `model`, with the fixture's callbacks. */
  function makePanel(model, config = FIXTURE.config) {
    const shell = new AccessScorePanelShell(root, {map, onClose: vi.fn(), log: callbacks.log});
    const feed = new AccessScoreClusterFeed({types: config.scored_types});
    return new AccessScoreRegionPanel(shell, {model, config, feed, ...callbacks});
  }

  /** The head's calls to action as `[hop, primary]`. */
  const actions = () => [...document.querySelectorAll('#acs-panel-actions a')]
    .map((a) => [a.dataset.acsHop, a.classList.contains('button--primary')]);
  const driverRows = () => [...root.querySelectorAll('[data-acs-driver]')];
  const photoIds = () => [...root.querySelectorAll('.acs-photos__item')].map((el) => el.dataset.labelId);

  test('opens scored with the report first, the eyebrow, the name as text, and the ranked facts', () => {
    stubFetch();
    const panel = makePanel(city());
    expect(panel.show(2)).toBe(true);
    expect(root.hidden).toBe(false);
    expect(document.getElementById('acs-panel-eyebrow').hidden).toBe(false);
    expect(document.getElementById('acs-panel-eyebrow').textContent).toBe('panel-kind-region');
    // The name is the region table's, and lands as text, never markup.
    expect(document.getElementById('acs-panel-title').textContent).toBe('Middle <b>');
    expect(root.querySelector('#acs-panel-title b')).toBeNull();
    expect(root.dataset.acsKind).toBe('region');
    expect(actions()).toEqual([['OpenReport_value=neighborhood', true], ['ExploreHere', false]]);
    expect(document.querySelector('#acs-panel-actions a').getAttribute('href')).toBe('/report/neighborhood/2');
    const facts = [...root.querySelectorAll('.acs-region__facts dt')].map((el) => el.textContent);
    expect(facts).toEqual(['region-rank', 'region-against-median', 'card-explored']);
    expect(root.querySelector('.acs-strip')).not.toBeNull();
    // Rank 2 of 3: a step each way, lower on the left and higher on the right as on the strip, each showing its score.
    expect([...root.querySelectorAll('[data-acs-step]')].map((b) => [b.dataset.acsStep, b.dataset.regionId]))
      .toEqual([['worse', '3'], ['better', '1']]);
    expect(root.querySelector('[data-acs-step="better"]').textContent).toMatch(/^region-step-better name=Best\d/);
    const betterScore = root.querySelector('[data-acs-step="better"] .acs-region__step-score').textContent;
    expect(root.querySelector('.acs-region__facts dd').textContent).toBe('region-rank-value rank=2 count=3');
    // The strip names this neighborhood's tick and the median's itself; a step button marks its neighbor while hovered.
    expect(root.querySelector('.acs-strip__hero').textContent).toMatch(/strip-mark-self\s+\d/);
    const median = root.querySelector('.acs-strip__label--median');
    const peek = root.querySelector('.acs-strip__label--peek');
    expect([median.hidden, peek.hidden]).toEqual([false, true]);
    // Hovering a step names its neighbor in the median's place under the track; leaving puts the median back.
    root.querySelector('[data-acs-step="better"]').dispatchEvent(new MouseEvent('mouseover', {bubbles: true}));
    expect([median.hidden, peek.hidden]).toEqual([true, false]);
    expect(peek.textContent).toMatch(/^Best /);
    root.querySelector('[data-acs-step="better"]').dispatchEvent(new FocusEvent('focusout', {bubbles: true}));
    expect([median.hidden, peek.hidden]).toEqual([false, true]);
    expect(root.querySelectorAll('.acs-row__tick').length).toBeGreaterThan(0);
    expect(panel.show(99)).toBe(false);
    // The step shows its neighbor's own score, the one that neighborhood's panel leads with.
    panel.show(1);
    expect(betterScore).toBe(root.querySelector('.acs-panel__score').textContent);
    expect(betterScore).not.toBe('0.0');
  });

  test('a neighbor\'s name reaches the step button and the strip\'s peek as text, never markup', () => {
    stubFetch();
    const panel = makePanel(city());
    // From the best, "worse" steps to "Middle <b>".
    panel.show(1);
    const step = root.querySelector('[data-acs-step="worse"]');
    expect(step.textContent).toContain('name=Middle <b>');
    expect(step.querySelector('b')).toBeNull();
    step.dispatchEvent(new MouseEvent('mouseover', {bubbles: true}));
    const peek = root.querySelector('.acs-strip__label--peek');
    expect(peek.hidden).toBe(false);
    expect(peek.textContent).toMatch(/^Middle <b> /);
    expect(peek.querySelector('b')).toBeNull();
  });

  test('the difference from the median is signed above and below it, and the median itself reads 0.0', () => {
    stubFetch();
    const panel = makePanel(city());
    const against = () => root.querySelectorAll('.acs-region__facts dd')[1].textContent;
    panel.show(1);
    expect(against()).toMatch(/^region-median-diff diff=\+\d+\.\d median=/);
    expect(against()).not.toMatch(/diff=\+0\.0 /);
    panel.show(3);
    expect(against()).toMatch(/^region-median-diff diff=−\d+\.\d median=/);
    // Neighborhood 2 is the median of three: no sign on a difference of nothing.
    panel.show(2);
    expect(against()).toMatch(/^region-median-diff diff=0\.0 median=/);
  });

  test.each([
    [4, [['HelpExplore', true], ['OpenReport_value=neighborhood', false]], true],
    [5, [['OpenReport_value=neighborhood', true]], true],
    [6, [['HelpExplore', true]], false],
  ])('neighborhood %i leads with what would help, and shows no ticks or steps', (id, expected, sections) => {
    stubFetch();
    const panel = makePanel(city());
    panel.show(id);
    expect(actions()).toEqual(expected);
    expect(root.querySelector('[data-acs-step]')).toBeNull();
    expect(root.querySelector('.acs-row__tick')).toBeNull();
    expect(root.querySelector('.acs-region__chip')).toBeNull();
    expect(root.querySelector('[data-acs-drivers]') !== null).toBe(sections);
    expect(root.querySelector('[data-acs-region-photos]') !== null).toBe(sections);
    if (id === 4) {
      expect(root.querySelector('#acs-region-drivers-title').textContent).toBe('region-so-far');
      expect(root.querySelector('.acs-card__progress')).not.toBeNull();
    }
    if (id === 6) {
      expect(root.textContent).toContain('region-unexplored-note percent=');
      // Nothing explored, nothing pictured: the feed is not asked.
      expect(window.fetch.mock.calls.filter(([input]) => String(input).includes('/v3/api/labelClusters')))
        .toEqual([]);
    }
  });

  test('a city of one neighborhood shows no rank, strip, median, steps or ticks', () => {
    stubFetch();
    const model = new AccessScoreModel(FIXTURE.config, {type: 'FeatureCollection', features: [
      street(GOOD, 1), street(BAD, 2), street(GOOD, 3),
    ]}, NO_INTERSECTIONS, [{region_id: 1, name: 'Only', rate: 1, total_distance_m: 300}]);
    makePanel(model).show(1);
    expect([...root.querySelectorAll('.acs-region__facts dt')].map((el) => el.textContent)).toEqual(['card-explored']);
    expect(root.querySelector('.acs-strip')).toBeNull();
    expect(root.querySelector('[data-acs-step]')).toBeNull();
    expect(root.querySelector('.acs-row__tick')).toBeNull();
    // A driver row is drawn, so the tick legend would show if anything asked for ticks.
    expect(driverRows().length).toBeGreaterThan(0);
    expect(root.querySelector('.acs-region__tick-legend')).toBeNull();
    expect(root.querySelector('.acs-region__chip')).toBeNull();
  });

  test('a reweighting rewrites the figures and keeps the pin, the photos and focus; nothing refetches', async () => {
    stubFetch({
      clustersByRegion: {2: [
        {label_cluster_id: 1, label_type: 'CurbRamp', street_edge_id: 2, intersection_id: null, region_id: 2,
          median_severity: 1, cluster_size: 1, label_ids: [11]},
      ]},
      labels: {11: {label_id: 11, label_type: 'CurbRamp', severity: 1, crop_url: null, backup_image_url: null}},
    });
    const model = city();
    const panel = makePanel(model);
    panel.show(2);
    await settle();
    const photo = root.querySelector('.acs-photos__item');
    expect(photo).not.toBeNull();
    const score = () => root.querySelector('.acs-panel__score').textContent;
    const before = score();
    const curbRampRow = () => driverRows().find((r) => r.dataset.acsDriver === 'CurbRamp');

    curbRampRow().click();
    expect(panel.pinnedType).toBe('CurbRamp');
    await settle();
    const pinnedPhoto = root.querySelector('.acs-photos__item');
    const fetches = window.fetch.mock.calls.length;
    const row = curbRampRow();
    row.focus();

    model.setState({weights: {...FIXTURE.config.presets.default, CurbRamp: 3 * FIXTURE.config.presets.default.CurbRamp}});
    panel.refresh();
    await settle();
    expect(score()).not.toBe(before);
    expect(panel.pinnedType).toBe('CurbRamp');
    // The ribbon's own nodes survive: the strip was not asked again.
    expect(root.querySelector('.acs-photos__item')).toBe(pinnedPhoto);
    expect(window.fetch.mock.calls.length).toBe(fetches);
    // The row was rebuilt, and focus moved onto its successor rather than falling to the page with the old one.
    expect(curbRampRow()).not.toBe(row);
    expect(document.activeElement).toBe(curbRampRow());
  });

  test('a pinned row weighted to nothing takes the pin with it, and focus on it goes to the title', async () => {
    stubFetch({
      clustersByRegion: {2: [
        {label_cluster_id: 1, label_type: 'CurbRamp', street_edge_id: 2, intersection_id: null, region_id: 2,
          median_severity: 1, cluster_size: 1, label_ids: [11]},
      ]},
      labels: {11: {label_id: 11, label_type: 'CurbRamp', severity: 1, crop_url: null, backup_image_url: null}},
    });
    const model = city();
    const panel = makePanel(model);
    panel.show(2);
    driverRows().find((r) => r.dataset.acsDriver === 'CurbRamp').click();
    driverRows().find((r) => r.dataset.acsDriver === 'CurbRamp').focus();
    await settle();
    expect(root.querySelector('.acs-photos__caption').textContent).toMatch(/^region-photos-note-type/);
    callbacks.onOnlyType.mockClear();

    model.setState({weights: {...FIXTURE.config.presets.default, CurbRamp: 0}});
    panel.refresh();
    await settle();
    expect(driverRows()).toEqual([]);
    expect(panel.pinnedType).toBeNull();
    expect(callbacks.onOnlyType).toHaveBeenCalledWith(null);
    expect(root.querySelector('[data-acs-filter-clear]').hidden).toBe(true);
    expect(root.querySelector('.acs-photos__caption').textContent).toBe('region-photos-note');
    // The weights moved it, not the reader: no unpin is logged.
    expect(callbacks.log).not.toHaveBeenCalledWith('PanelUnpinRow', 'CurbRamp');
    expect(document.activeElement).toBe(document.getElementById('acs-panel-title'));
  });

  test('a pressed row keeps the photos and the map\'s dots to its type; release gives every type back', async () => {
    stubFetch({
      clustersByRegion: {2: [
        {label_cluster_id: 1, label_type: 'CurbRamp', street_edge_id: 2, intersection_id: null, region_id: 2,
          median_severity: 1, cluster_size: 1, label_ids: [11]},
        {label_cluster_id: 2, label_type: 'Obstacle', street_edge_id: 3, intersection_id: null, region_id: 2,
          median_severity: 3, cluster_size: 1, label_ids: [12]},
      ]},
      labels: {
        11: {label_id: 11, label_type: 'CurbRamp', severity: 1, crop_url: null, backup_image_url: null},
        12: {label_id: 12, label_type: 'Obstacle', severity: 3, crop_url: null, backup_image_url: null},
      },
    });
    const panel = makePanel(city());
    panel.show(2);
    await settle();
    expect(photoIds()).toEqual(['12', '11']);
    expect(callbacks.onOnlyType).not.toHaveBeenCalled();

    const row = driverRows().find((r) => r.dataset.acsDriver === 'CurbRamp');
    row.click();
    await settle();
    expect(callbacks.onOnlyType).toHaveBeenLastCalledWith('CurbRamp');
    expect(callbacks.log).toHaveBeenCalledWith('PanelPinRow', 'CurbRamp');
    expect(row.getAttribute('aria-pressed')).toBe('true');
    expect(photoIds()).toEqual(['11']);
    const chip = root.querySelector('[data-acs-filter-clear]');
    expect(chip.hidden).toBe(false);

    // The chip unpins, and the photos come back whole.
    chip.focus();
    chip.click();
    await settle();
    expect(callbacks.onOnlyType).toHaveBeenLastCalledWith(null);
    expect(callbacks.log).toHaveBeenCalledWith('PanelUnpinRow', 'CurbRamp');
    expect(document.activeElement.id).toBe('acs-region-photos-title');
    expect(photoIds()).toEqual(['12', '11']);

    // Pinned, then the shell closes: the map gets every type back.
    driverRows().find((r) => r.dataset.acsDriver === 'CurbRamp').click();
    callbacks.onOnlyType.mockClear();
    panel.close();
    expect(callbacks.onOnlyType).toHaveBeenCalledWith(null);
  });

  test('a late feed answer for the neighborhood before is dropped', async () => {
    let releaseFirst;
    const late = new Promise((resolve) => {
      releaseFirst = resolve;
    });
    const json = (body) => ({ok: true, status: 200, json: () => Promise.resolve(body)});
    const clusterOf = (id, region, labelId) => ({type: 'Feature', geometry: null, properties: {
      label_cluster_id: id, label_type: 'CurbRamp', street_edge_id: 1, intersection_id: null, region_id: region,
      median_severity: 1, cluster_size: 1, label_ids: [labelId]}});
    window.fetch = vi.fn((input) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname === '/v3/api/labelClusters') {
        const region = url.searchParams.get('regionId');
        const body = {type: 'FeatureCollection', features: [clusterOf(Number(region), Number(region), 100 + Number(region))]};
        return region === '1' ? late.then(() => json(body)) : Promise.resolve(json(body));
      }
      const m = /^\/label\/id\/(\d+)$/.exec(url.pathname);
      return Promise.resolve(json({label_id: Number(m[1]), label_type: 'CurbRamp', severity: 1, crop_url: null,
        backup_image_url: null}));
    });
    const panel = makePanel(city());
    panel.show(1);
    panel.show(2);
    await settle();
    releaseFirst();
    await settle();
    expect(photoIds()).toEqual(['102']);
  });

  test('a vote\'s fresh label redraws the panel\'s own photo', async () => {
    stubFetch({
      clustersByRegion: {2: [{label_cluster_id: 1, label_type: 'CurbRamp', street_edge_id: 2, intersection_id: null,
        region_id: 2, median_severity: 1, cluster_size: 1, label_ids: [11]}]},
      labels: {11: {label_id: 11, label_type: 'CurbRamp', severity: 1, crop_url: null, backup_image_url: null,
        num_agree: 0}},
    });
    const panel = makePanel(city());
    panel.show(2);
    await settle();
    const before = root.querySelector('.acs-photos__item').innerHTML;
    panel.refreshLabel({label_id: 11, label_type: 'CurbRamp', severity: 3, crop_url: null, backup_image_url: null,
      num_agree: 4, user_validation: 'Agree'});
    expect(root.querySelector('.acs-photos__item').innerHTML).not.toBe(before);
  });

  test('a rank step asks the host, and focus stays on the steps, moving to the other at an end', () => {
    stubFetch();
    const panel = makePanel(city());
    panel.show(2);
    const step = (dir) => root.querySelector(`[data-acs-step="${dir}"]`);
    step('better').focus();
    step('better').click();
    expect(callbacks.log).toHaveBeenCalledWith('PanelRegionStep', 'better');
    expect(callbacks.onStep).toHaveBeenCalledWith(1);
    // The host's selection comes back as a show without focus: region 1 is the top, so "better" is gone.
    panel.show(1, {focus: false});
    expect(step('better')).toBeNull();
    expect(document.activeElement).toBe(step('worse'));
    expect(document.getElementById('acs-panel-status').textContent).toMatch(/^region-status name=Best /);
    step('worse').click();
    panel.show(2, {focus: false});
    expect(document.activeElement).toBe(step('worse'));
    // The status speaks for that step only: any other selection, scored or not, leaves it empty rather than naming
    // the neighborhood the step landed on under another's title.
    const status = () => document.getElementById('acs-panel-status').textContent;
    expect(status()).toMatch(/^region-status name=Middle/);
    panel.show(3);
    expect(status()).toBe('');
    panel.show(2, {focus: false});
    panel.show(4, {focus: false});
    expect(status()).toBe('');

    // Safari does not focus a button on click; the step still lands focus and the status on the steps.
    panel.show(2);
    document.activeElement.blur();
    step('better').click();
    panel.show(1, {focus: false});
    expect(document.activeElement).toBe(step('worse'));
    expect(status()).toMatch(/^region-status name=Best /);
  });

  test('a street in the list, or the steepest, opens the street panel; the report link carries #report-overview', () => {
    stubFetch();
    const config = {...FIXTURE.config, grade: {region_steep_share_class_breaks: [0.1, 0.3],
      walking_surface_limit: 0.05, ramp_limit: 0.083, region_min_grade_coverage: 0.3, sources: []}};
    makePanel(city(config, STEEP), config).show(2);
    const streets = [...root.querySelectorAll('.acs-region__street')];
    // Worst first, and only the neighborhood's own.
    expect(streets.map((b) => b.dataset.acsOpenStreet)).toEqual(['3', '2', '10']);
    streets[0].click();
    expect(callbacks.onOpenStreet).toHaveBeenCalledWith(3);
    expect(callbacks.log).toHaveBeenCalledWith('PanelRegionStreet_streetId', 3);
    expect(root.querySelector('.acs-region__all').getAttribute('href')).toBe('/report/neighborhood/2#report-overview');
    const steepest = root.querySelector('.acs-region__steepest');
    expect(steepest.dataset.acsOpenStreet).toBe('2');
    steepest.click();
    expect(callbacks.onOpenStreet).toHaveBeenLastCalledWith(2);
    // Grade lowers this neighborhood's score, so it is among the drivers, as a plain row with no pin.
    expect(root.querySelector('.acs-row[data-type="grade"]')?.tagName).toBe('LI');
  });

  test('the grade facts lead while the map is colored by grade, and follow the photos otherwise', () => {
    stubFetch();
    const config = {...FIXTURE.config, grade: {region_steep_share_class_breaks: [0.1, 0.3],
      walking_surface_limit: 0.05, ramp_limit: 0.083, region_min_grade_coverage: 0.3, sources: []}};
    const panel = makePanel(city(config, STEEP), config);
    panel.show(2);
    expect(root.querySelector('[data-acs-grade-tail] #acs-region-grade-title')).not.toBeNull();
    callbacks.drawing.mockReturnValue({showingGrade: true});
    panel.refresh();
    expect(root.querySelector('[data-acs-grade-lead] #acs-region-grade-title')).not.toBeNull();
    expect(root.querySelector('[data-acs-grade-tail]').innerHTML).toBe('');
  });

  test('another neighborhood opens unpinned, and the map gets every type back', () => {
    stubFetch();
    const panel = makePanel(city());
    panel.show(2);
    driverRows().find((r) => r.dataset.acsDriver === 'CurbRamp').click();
    expect(panel.pinnedType).toBe('CurbRamp');
    callbacks.onOnlyType.mockClear();
    panel.show(1);
    expect(panel.pinnedType).toBeNull();
    expect(callbacks.onOnlyType).toHaveBeenCalledWith(null);
    expect(driverRows().every((r) => r.getAttribute('aria-pressed') === 'false')).toBe(true);
    expect(root.querySelector('[data-acs-filter-clear]').hidden).toBe(true);
  });

  test('a click in the shell while another view holds it is not this panel\'s', () => {
    stubFetch();
    const shell = new AccessScorePanelShell(root, {map, onClose: vi.fn(), log: callbacks.log});
    const panel = new AccessScoreRegionPanel(shell, {
      model: city(), config: FIXTURE.config, feed: new AccessScoreClusterFeed({types: FIXTURE.config.scored_types}),
      ...callbacks,
    });
    panel.show(2);
    // Another view claims the shell and renders markup that happens to carry the panel's attributes.
    shell.claim({});
    shell.els.body.innerHTML = '<button data-acs-driver="CurbRamp"></button><button data-acs-step="better" '
      + 'data-region-id="1"></button>';
    callbacks.onOnlyType.mockClear();
    callbacks.log.mockClear();
    shell.els.body.querySelector('[data-acs-driver]').click();
    shell.els.body.querySelector('[data-acs-step]').click();
    expect(callbacks.onOnlyType).not.toHaveBeenCalled();
    expect(callbacks.onStep).not.toHaveBeenCalled();
    expect(callbacks.log).not.toHaveBeenCalled();
    expect(panel.pinnedType).toBeNull();
  });

  test('a close while the photos load drops them: no label is fetched for a panel that is gone', async () => {
    let releaseFeed;
    const late = new Promise((resolve) => {
      releaseFeed = resolve;
    });
    const json = (body) => ({ok: true, status: 200, json: () => Promise.resolve(body)});
    window.fetch = vi.fn((input) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname === '/v3/api/labelClusters') {
        return late.then(() => json({type: 'FeatureCollection', features: [{type: 'Feature', geometry: null,
          properties: {label_cluster_id: 1, label_type: 'CurbRamp', street_edge_id: 2, intersection_id: null,
            region_id: 2, median_severity: 1, cluster_size: 1, label_ids: [11]}}]}));
      }
      return Promise.resolve(json({label_id: 11, label_type: 'CurbRamp', severity: 1, crop_url: null,
        backup_image_url: null}));
    });
    const panel = makePanel(city());
    panel.show(2);
    panel.close();
    releaseFeed();
    await settle();
    const labelFetches = window.fetch.mock.calls.filter(([input]) => String(input).includes('/label/id/'));
    expect(labelFetches).toEqual([]);
  });

  describe('a street-condition row reads as a length share (#6225)', () => {
    /** Clusters of one type, all in the first severity bucket. */
    const clusters = (counts) => ({
      severity_counts: Object.fromEntries(Object.entries(counts).map(([type, n]) => [type, {1: n}])),
    });
    /** One explored neighborhood of a flagged street and a clean one, at the given lengths. */
    const flagged = (flaggedM, cleanM) => new AccessScoreModel(FIXTURE.config, {type: 'FeatureCollection', features: [
      street({}, 1, {length_meters: flaggedM, ...clusters({NoSidewalk: 2, Obstacle: 1})}),
      street({}, 2, {length_meters: cleanM}),
    ]}, NO_INTERSECTIONS, [{region_id: 1, name: 'Only', rate: 1, total_distance_m: flaggedM + cleanM}]);
    const note = (type) => root.querySelector(`[data-acs-driver="${type}"] .acs-row__label small`).textContent;

    test('NoSidewalk gives the share of explored street length; Obstacle keeps its cluster count', () => {
      stubFetch();
      makePanel(flagged(300, 100)).show(1);
      expect(note('NoSidewalk')).toBe('region-row-length-share share=75%');
      expect(note('NoSidewalk')).not.toMatch(/clusters/);
      expect(note('Obstacle')).toMatch(/^region-row-clusters count=1 /);
    });

    test('a share under 0.1% prints as 0.1%, never 0%', () => {
      stubFetch();
      makePanel(flagged(1, 9999)).show(1);
      expect(note('NoSidewalk')).toBe('region-row-length-share share=0.1%');
    });

    test('the floor lifts only a share above 0: a share of exactly 0 prints 0%', () => {
      stubFetch();
      const model = flagged(300, 100);
      vi.spyOn(model, 'regionConditionShares').mockReturnValue({NoSidewalk: 0});
      makePanel(model).show(1);
      expect(note('NoSidewalk')).toBe('region-row-length-share share=0%');
    });

    test('a share over 99.9% prints as 99.9%, never 100%', () => {
      stubFetch();
      makePanel(flagged(9999, 1)).show(1);
      expect(note('NoSidewalk')).toBe('region-row-length-share share=99.9%');
    });

    test('the ceiling holds only a share below 1: every explored street flagged prints 100%', () => {
      stubFetch();
      const model = flagged(300, 100);
      vi.spyOn(model, 'regionConditionShares').mockReturnValue({NoSidewalk: 1});
      makePanel(model).show(1);
      expect(note('NoSidewalk')).toBe('region-row-length-share share=100%');
    });

    test('no share, no note', () => {
      stubFetch();
      const model = flagged(300, 100);
      vi.spyOn(model, 'regionConditionShares').mockReturnValue({NoSidewalk: null});
      makePanel(model).show(1);
      expect(note('NoSidewalk')).toBe('');
      expect(note('Obstacle')).toMatch(/^region-row-clusters /);
    });
  });

  test('a custom weighting is stamped on the score', () => {
    stubFetch();
    callbacks.drawing.mockReturnValue({customWeights: true});
    makePanel(city()).show(1);
    expect(root.querySelector('.acs-card__stamp').textContent).toBe('custom-weights');
  });
});
