/**
 * Tests for the LabelMap search-pin "explore here" popup builder (frontend/js/labelMapLocationSearch.js, #4451).
 *
 * The load-bearing contract: the place name, street address, and region name shown in the popup come from
 * OUTSIDE this codebase (Mapbox Search Box results are built on user-editable OSM data), so they must land in the
 * DOM as text, never as markup — the file's innerHTML template may only carry trusted structure. These tests feed
 * hostile strings through `buildExploreHereContent` and assert nothing parses as an element. Also pins the
 * progress-bar gating (no "100% explored" pitch), the href passthrough, and `streetAddress`'s fallback chain.
 *
 * The pin/marker/Escape wiring around the popup is covered in labelMapSearchClear.test.js.
 */

import { loadModules, mockModule } from './loader.js';

const i18next = { t: (key) => key };
mockModule('i18next', () => ({ default: i18next }));

const loadModule = () => loadModules('frontend/js/labelMapLocationSearch.js');

/** A map stub whose rendered region layer is absent (point outside the deployment). */
const mapWithoutRegion = { getLayer: () => null };

/**
 * A map stub that reports one rendered region under the pin, carrying the backend's completion figures.
 * @param {string} regionName
 * @param {number} exploredPercent - The whole percent the backend shows.
 * @param {boolean} [needsExploring] - Whether the backend says streets are left.
 */
function mapWithRegion(regionName, exploredPercent, needsExploring = exploredPercent < 100) {
  return {
    getLayer: () => ({}),
    project: () => ({ x: 0, y: 0 }),
    queryRenderedFeatures: () => [{
      properties: { name: regionName, explored_percent: exploredPercent, needs_exploring: needsExploring },
    }],
  };
}

const HREF = '/explore?lat=40.9&lng=-74.02&placeName=Town%20Hall';

describe('buildExploreHereContent', () => {
  let mod;

  beforeEach(async () => {
    // Identity-t mock, except the percent interpolation which the progress assertions need realized.
    Object.assign(i18next, {
      t: (key, opts) => (opts && opts.percent !== undefined ? `${opts.percent}% explored` : key),
    });
    mod = await loadModule();
  });

  test('hostile place name and address render as text, not markup', () => {
    const payload = '<img src=x onerror="window.__pwned = 1">';
    const el = mod.buildExploreHereContent(mapWithoutRegion, 40.9, -74.02, payload, '<b>addr</b>', HREF);

    expect(el.querySelector('img')).toBeNull();
    expect(el.querySelector('b')).toBeNull();
    expect(window.__pwned).toBeUndefined();
    expect(el.querySelector('.explore-here__place').textContent).toBe(payload);
    expect(el.querySelector('.explore-here__address').textContent).toBe('<b>addr</b>');
  });

  test('hostile region name renders as text, and the progress bar reflects the completion rate', () => {
    const map = mapWithRegion('<script>bad()</script>', 42);
    const el = mod.buildExploreHereContent(map, 40.9, -74.02, 'Town Hall', '', HREF);

    expect(el.querySelector('script')).toBeNull();
    expect(el.querySelector('.explore-here__region').textContent).toBe('<script>bad()</script>');
    expect(el.querySelector('.explore-here__percent').textContent).toContain('42% explored');
    expect(el.querySelector('.explore-here__fill').style.width).toBe('42%');
  });

  test('a fully-explored region gets no progress pitch', () => {
    const el = mod.buildExploreHereContent(mapWithRegion('Somewhere', 100), 40.9, -74.02, 'X', '', HREF);
    expect(el.querySelector('.explore-here__context')).toBeNull();
    expect(el.querySelector('.explore-here__track')).toBeNull();
  });

  // #6150: one rule, the backend's. A region two meters short of its total reads 100% and has nothing left.
  test('a region the backend counts as explored gets no pitch, whatever its raw distances', () => {
    const el = mod.buildExploreHereContent(mapWithRegion('Sagamore Park', 100, false), 40.9, -74.02, 'X', '', HREF);
    expect(el.querySelector('.explore-here__context')).toBeNull();
  });

  test('a region drawn without the backend\'s figures gets no pitch', () => {
    const el = mod.buildExploreHereContent(mapWithRegion('Somewhere', undefined, undefined), 40.9, -74.02, 'X', '', HREF);
    expect(el.querySelector('.explore-here__context')).toBeNull();
    const half = mod.buildExploreHereContent(mapWithRegion('Somewhere', undefined, true), 40.9, -74.02, 'X', '', HREF);
    expect(half.querySelector('.explore-here__context')).toBeNull();
  });

  test('empty place name and address emit no empty paragraphs', () => {
    const el = mod.buildExploreHereContent(mapWithoutRegion, 40.9, -74.02, '', '', HREF);
    expect(el.querySelector('.explore-here__place')).toBeNull();
    expect(el.querySelector('.explore-here__address')).toBeNull();
  });

  test('the explore button links to exactly the href it was given', () => {
    const el = mod.buildExploreHereContent(mapWithoutRegion, 40.9, -74.02, 'Town Hall', '', HREF);
    expect(el.querySelector('.explore-here-button').getAttribute('href')).toBe(HREF);
  });
});

describe('streetAddress', () => {
  let mod;

  beforeEach(async () => {
    Object.assign(i18next, { t: (key) => key });
    mod = await loadModule();
  });

  test('prefers the structured context address', () => {
    expect(mod.streetAddress({ context: { address: { name: '100 Elizabeth Ave' } } })).toBe('100 Elizabeth Ave');
  });

  test('falls back to the flat address property, then the first segment of the formatted address', () => {
    expect(mod.streetAddress({ address: '1 Main St' })).toBe('1 Main St');
    expect(mod.streetAddress({ full_address: '2 Oak Ln, Teaneck, NJ 07666' })).toBe('2 Oak Ln');
  });

  test('returns an empty string when the result carries no address at all', () => {
    expect(mod.streetAddress({})).toBe('');
  });
});
