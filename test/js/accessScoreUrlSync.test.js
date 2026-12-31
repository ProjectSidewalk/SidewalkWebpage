/**
 * Tests for AccessScoreUrlSync (frontend/js/access-score/AccessScoreUrlSync.js, #5217): the tool's state as a
 * shareable URL. Reading validates every token against the engine config so a stale or hand-edited link degrades
 * to the defaults; writing omits params at their defaults and preserves params the tool doesn't own.
 */

import fs from 'fs';
import path from 'path';
import { loadModules, REPO_ROOT } from './loader.js';

const read = (p) => fs.readFileSync(path.join(REPO_ROOT, p), 'utf8');
const FIXTURE = JSON.parse(read('test/fixtures/accessScoreParity.json'));

describe('AccessScoreUrlSync', () => {
  let AccessScoreUrlSync;
  let AccessScoreModel;
  const config = FIXTURE.config;

  beforeAll(async () => {
    ({ AccessScoreModel, AccessScoreUrlSync } = await loadModules('frontend/js/access-score/AccessScoreModel.js',
      'frontend/js/access-score/AccessScoreUrlSync.js'));
  });

  test('reads a full state, filling unnamed weights from the engine defaults', () => {
    const { state, selection } = AccessScoreUrlSync.read(config,
      '?unit=regions&w=CurbRamp:1.5,Obstacle:0&unaudited=0&clusters=0&sel=42');
    expect(state.unit).toBe('regions');
    expect(state.weights.CurbRamp).toBe(1.5);
    expect(state.weights.Obstacle).toBe(0);
    expect(state.weights.Signal).toBe(config.presets.default.Signal);
    expect(state.showUnaudited).toBe(false);
    expect(state.showClusters).toBe(false);
    expect(selection).toBe(42);
  });

  test('drops tokens the config does not know, and params from older builds, keeping the rest', () => {
    const { state, selection } = AccessScoreUrlSync.read(config,
      '?unit=blocks&preset=barriers&w=Dragons:2,CurbRamp:-1,Obstacle:abc&sev=0.2&minc=80&sel=-3');
    expect(state).toEqual({});
    expect(selection).toBeNull();
  });

  test('reads the enabled categories in catalog order, "all" as every category, and a linked place', () => {
    const { state, place } = AccessScoreUrlSync.read(config,
      '?pc=transit,school,casino&place=40.88050,-74.01050&placeName=Teaneck+High+School');
    expect(state.placeCategories).toEqual(['school', 'transit']);
    expect(AccessScoreUrlSync.read(config, '?pc=all').state.placeCategories).toBeNull();
    expect(place).toEqual({ lat: 40.8805, lng: -74.0105, name: 'Teaneck High School' });
    // The full list spelled out reads as "all"; nothing the catalog knows is not a request, and an absent
    // param is the default (none on).
    expect(AccessScoreUrlSync.read(config, `?pc=${config.place_categories.join(',')}`).state.placeCategories)
      .toBeNull();
    expect(AccessScoreUrlSync.read(config, '?pc=casino').state.placeCategories).toBeUndefined();
    expect(AccessScoreUrlSync.read(config, '').state.placeCategories).toBeUndefined();
    for (const bad of ['40.88', '91,0', '0,181', 'abc,def', '']) {
      expect(AccessScoreUrlSync.read(config, `?place=${bad}`).place).toBeNull();
    }
    expect(AccessScoreUrlSync.read(config, '?place=40.88,-74.01').place).toEqual({ lat: 40.88, lng: -74.01, name: null });
  });

  test('reads the dark basemap flag', () => {
    expect(AccessScoreUrlSync.read(config, '?dark=1').dark).toBe(true);
    expect(AccessScoreUrlSync.read(config, '?dark=0').dark).toBe(false);
    expect(AccessScoreUrlSync.read(config, '').dark).toBe(false);
  });

  test('reads the dock params and drops a brush that is off the bin edges', () => {
    const { dock } = AccessScoreUrlSync.read(config, '?dock=0&b=40-60&focus=7');
    expect(dock).toEqual({ open: false, brush: { kind: 'score', from: 4, to: 6 }, focus: 7 });
    expect(AccessScoreUrlSync.read(config, '').dock).toEqual({ open: true, brush: null, focus: null });
    expect(AccessScoreUrlSync.read(config, '?focus=0').dock.focus).toBeNull();
    expect(AccessScoreUrlSync.read(config, '?focus=abc').dock.focus).toBeNull();
    for (const b of ['41-60', '80-85', '60-40', '0-105', '40', '40-40', 'abc']) {
      expect(AccessScoreUrlSync.read(config, `?b=${b}`).dock.brush).toBeNull();
    }
  });

  test('writes only what differs from the defaults, keeps foreign params, and stamps the viewport', () => {
    window.history.replaceState(null, '', '/accessScore?regions=5&lat=1&lng=2');
    const model = new AccessScoreModel(config, { type: 'FeatureCollection', features: [] },
      { type: 'FeatureCollection', features: [] }, []);
    const map = {
      on: () => {},
      getCenter: () => ({ lat: 40.88, lng: -74.01 }),
      getZoom: () => 13.5,
    };
    const sync = new AccessScoreUrlSync(model, map);
    expect(sync.reportHref(3)).toBe('/report/neighborhood/3');
    sync.writeNow();
    let params = new URLSearchParams(window.location.search);
    expect(params.get('regions')).toBe('5');
    expect(params.get('lat')).toBe('40.88000');
    expect(params.get('zoom')).toBe('13.50');
    for (const name of ['unit', 'w', 'unaudited', 'clusters', 'pc', 'sel', 'place', 'placeName', 'dock',
      'b', 'dark', 'focus']) {
      expect(params.has(name)).toBe(false);
    }

    model.setState({ unit: 'regions', weights: { Obstacle: 1.75 }, showClusters: false,
      placeCategories: ['school', 'transit'] });
    sync.setSelection(7);
    sync.setDock({ open: false, brush: { from: 4, to: 6 }, focus: 3 });
    sync.setDark(true);
    sync.setPlace({ lat: 40.880504, lng: -74.010498, name: 'Teaneck High School' });
    sync.writeNow();
    params = new URLSearchParams(window.location.search);
    expect(params.get('pc')).toBe('school,transit');
    expect(params.get('place')).toBe('40.88050,-74.01050');
    expect(params.get('placeName')).toBe('Teaneck High School');
    expect(params.get('dark')).toBe('1');
    expect(params.get('dock')).toBe('0');
    expect(params.get('b')).toBe('40-60');
    expect(params.get('unit')).toBe('regions');
    expect(params.get('w')).toContain('Obstacle:1.75');
    // A report link carries the same weights, and none of the map's own state (#6046).
    const report = new URL(sync.reportHref(3), window.location.origin);
    expect(report.pathname).toBe('/report/neighborhood/3');
    expect([...report.searchParams]).toEqual([['w', params.get('w')]]);
    expect(params.get('clusters')).toBe('0');
    expect(params.get('sel')).toBe('7');
    expect(params.get('focus')).toBe('3');

    // Round trip: what was written reads back as the same state.
    const back = AccessScoreUrlSync.read(config, window.location.search);
    expect(back.state.weights.Obstacle).toBe(1.75);
    expect(back.state.unit).toBe('regions');
    expect(back.state.showClusters).toBe(false);
    expect(back.state.placeCategories).toEqual(['school', 'transit']);
    expect(back.place).toEqual({ lat: 40.8805, lng: -74.0105, name: 'Teaneck High School' });
    expect(back.selection).toBe(7);

    // "Select all" writes `all` rather than the list, and "Deselect all" is the default, so it writes nothing.
    model.setState({ placeCategories: null });
    sync.writeNow();
    expect(new URLSearchParams(window.location.search).get('pc')).toBe('all');
    expect(AccessScoreUrlSync.read(config, window.location.search).state.placeCategories).toBeNull();
    model.setState({ placeCategories: [] });
    sync.writeNow();
    expect(new URLSearchParams(window.location.search).has('pc')).toBe(false);

    // A closed card and an unnamed place drop their params again.
    sync.setPlace({ lat: 40.88, lng: -74.01, name: null });
    sync.writeNow();
    params = new URLSearchParams(window.location.search);
    expect(params.get('place')).toBe('40.88000,-74.01000');
    expect(params.has('placeName')).toBe(false);
    sync.setPlace(null);
    sync.writeNow();
    expect(new URLSearchParams(window.location.search).has('place')).toBe(false);
    expect(back.dark).toBe(true);
    expect(back.dock).toEqual({ open: false, brush: { kind: 'score', from: 4, to: 6 }, focus: 3 });
  });

  // The City Report takes grade on or off and nothing else, so a link to it says when it shows other weights (#6046).
  test.each([
    ['the defaults', {}, '', false],
    ['grade off', {slope: {weight: 0}}, '?gs=w%3A0', false],
    ['one type custom', {weights: {CurbRamp: 0}}, '', true],
    ['grade at half weight', {slope: {weight: 0.5}}, '', true],
    ['grade off with the barrier on', {slope: {weight: 0, barrierEnabled: true}}, '?gs=w%3A0', true],
    ['grade off with its other settings changed', {slope: {weight: 0, statistic: 'mean_grade', includeApproximate: true}},
      '?gs=w%3A0', false],
    ['one type custom and grade off', {weights: {CurbRamp: 0}, slope: {weight: 0}}, '?gs=w%3A0', true],
  ])('the City Report link under %s', (_, state, search, standard) => {
    const empty = { type: 'FeatureCollection', features: [] };
    const model = new AccessScoreModel(config, empty, empty, []);
    model.setState(state);
    const sync = new AccessScoreUrlSync(model, { on: () => {} });
    expect(sync.cityReportParams()).toEqual({ search, standard });
  });
});
