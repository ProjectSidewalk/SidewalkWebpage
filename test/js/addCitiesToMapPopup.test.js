/**
 * Regression test for the /cities map city popup — frontend/js/ps-map/addCitiesToMap.js.
 *
 * Guards issue #4591: the popup read `stats.validations.total_validations` from /v3/api/overallStats after that total
 * had moved under `stats.validations.combined` (the endpoint was restructured into combined/human/ai sub-objects).
 * The result was that the "Validations" cell always rendered 0 while distance and labels populated correctly. This
 * pins the popup's read paths against a realistic overallStats response shape so the same field drift can't recur
 * silently (the `|| 0` fallback turns a moved field into a wrong value, not a thrown error).
 */

import { loadModules, mockModule, useUtil } from './loader.js';

// format-number echoes the raw value so tests can assert exact numbers; other keys just return the key.
mockModule('i18next', () => ({ default: {
  t: (key, opts) => {
    if (key === 'common:format-number') return String(opts.val);
    return key;
  },
} }));

// Realistic slice of /v3/api/overallStats: validation totals live under validations.combined/human/ai (#4591),
// labels under labels.count (AI's part under labels.count_from_ai), distance at km_mapped.
const GOOD_STATS = {
  km_mapped: 1234,
  labels: { count: 21649, count_from_ai: 0 },
  validations: {
    combined: { total_validations: 32747 },
    human: { total_validations: 32747 },
    ai: { total_validations: 0 },
  },
};

// The pre-restructure shape the buggy code expected: a flat total_validations with no `combined` sub-object.
const OLD_FLAT_STATS = {
  km_mapped: 1234,
  labels: { count: 21649 },
  validations: { total_validations: 32747 },
};

// Mirrors the [data-stat] hooks in app/views/common/cityPopupTemplate.scala.html (only the parts the JS touches).
const POPUP_TEMPLATE = `
  <template id="city-popup-template">
    <div class="popup-content">
      <h3 class="popup-title"></h3>
      <div class="popup-stats-grid">
        <div class="popup-stat-value" data-stat="distance">-</div>
        <div class="popup-stat-header">Labels</div>
        <div class="popup-stat-value" data-stat="labels">-</div>
        <span data-ai-stat="labels" hidden>+<span data-ai-count>0</span> by AI</span>
        <div class="popup-stat-header">Validations</div>
        <div class="popup-stat-value" data-stat="validations">-</div>
        <span data-ai-stat="validations" hidden>+<span data-ai-count>0</span> by AI</span>
      </div>
      <a href="#" class="popup-link city-selection-trigger"></a>
    </div>
  </template>`;

// Captures the DocumentFragment the popup is populated with so tests can inspect the rendered cells.
let lastPopupContent;

/**
 * Minimal mapboxgl.Popup stub: the fluent methods return `this`; setDOMContent records the fragment.
 */
class FakePopup {
  setLngLat() { return this; }
  setHTML() { return this; }
  addTo() { return this; }
  setDOMContent(content) { lastPopupContent = content; return this; }
}

class FakeLngLatBounds {
  extend() { return this; }
}

/**
 * Build a stub Mapbox map that records the handlers registered via `map.on(type, layer, cb)` so a test can fire a
 * synthetic click. getLayer() returns truthy so addCitiesToMap's completion promise resolves immediately.
 * @returns {object} The fake map, exposing captured handlers on `.handlers` keyed as `type` or `type:layer`.
 */
function makeFakeMap() {
  const handlers = {};
  return {
    handlers,
    addSource() {},
    addLayer() {},
    on(type, layerOrCb, maybeCb) {
      handlers[maybeCb ? `${type}:${layerOrCb}` : type] = maybeCb || layerOrCb;
    },
    getCanvas() { return { style: {} }; },
    setFeatureState() {},
    setMinZoom() {},
    setMaxZoom() {},
    setProjection() {},
    setMaxBounds() {},
    fitBounds() {},
    getLayer() { return true; },
  };
}

/**
 * Synthetic click event for a public city, matching the feature shape addCitiesToMap reads.
 *
 * @param {object} [overrides] - Feature properties to replace, e.g. a withheld `url` for a private deployment.
 * @returns {object} A Mapbox-style click event with one feature.
 */
function makeClickEvent(overrides = {}) {
  return {
    features: [{
      id: 'seattle',
      properties: {
        url: 'https://example.org',
        city_id: 'seattle',
        city_name_formatted: 'Seattle, WA',
        city_name_short: 'Seattle',
        visibility: 'public',
        ...overrides,
      },
      geometry: { coordinates: [-122.33, 47.6] },
    }],
  };
}

/**
 * Fresh citiesData GeoJSON for each run (addCitiesToMap mutates features in place).
 * @returns {object} GeoJSON FeatureCollection-ish object with one city.
 */
function makeCitiesData() {
  return { features: [{ properties: { city_id: 'seattle' }, geometry: { coordinates: [-122.33, 47.6] } }] };
}

/**
 * Install a global `fetch` stub resolving to the given JSON body.
 * @param {object} body - The object the stubbed fetch resolves with as JSON.
 */
function stubFetch(body) {
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) })));
}

describe('addCitiesToMap city popup (#4591)', () => {
  let addCitiesToMap;
  let map;

  beforeEach(async () => {
    document.body.innerHTML = POPUP_TEMPLATE;
    lastPopupContent = undefined;
    // Units come from the server's <html> stamp, which util reads back; these tests run in metric. The real
    // longDistanceToString goes through i18next's `distance` formatter, which AppManager registers.
    useUtil({
      isMetric: () => true,
      longDistanceToString: (km, precision = 0) => `${km.toFixed(precision)} km`,
    });
    mockModule('frontend/js/common/mapboxgl.js',
      () => ({ default: { Popup: FakePopup, LngLatBounds: FakeLngLatBounds } }));
    ({ addCitiesToMap } = await loadModules('frontend/js/ps-map/addCitiesToMap.js'));
    map = makeFakeMap();
  });

  /**
     * Wire up the map, fire a city click with the given stats body, and wait for the async handler to finish.
     * @param {object} statsBody - The overallStats JSON the stubbed fetch returns.
     */
  async function clickCity(statsBody, overrides = {}) {
    stubFetch(statsBody);
    await addCitiesToMap(map, makeCitiesData(), { mapName: 'cities-map', logClicks: false });
    await map.handlers['click:cities'](makeClickEvent(overrides));
  }

  const validationsCell = () => lastPopupContent.querySelector('[data-stat="validations"]').textContent;
  const labelsCell = () => lastPopupContent.querySelector('[data-stat="labels"]').textContent;
  const distanceCell = () => lastPopupContent.querySelector('[data-stat="distance"]').textContent;
  /** @returns {string[]} The AI shares that are showing. */
  const aiShares = () => [...lastPopupContent.querySelectorAll('[data-ai-stat]:not([hidden])')]
    .map((el) => el.textContent);

  test('fetches overallStats from the clicked city origin', async () => {
    await clickCity(GOOD_STATS);
    expect(window.fetch).toHaveBeenCalledWith('https://example.org/v3/api/overallStats');
  });

  test('populates all three stat cells from the current overallStats shape', async () => {
    await clickCity(GOOD_STATS);
    expect(validationsCell()).toBe('32747'); // stats.validations.human.total_validations
    expect(labelsCell()).toBe('21649'); // stats.labels.count − stats.labels.count_from_ai
    expect(distanceCell()).toBe('1234 km'); // stats.km_mapped
    expect(aiShares()).toEqual([]);
  });

  test('shows people\'s work in the cells and AI\'s share under them (#6092)', async () => {
    await clickCity({
      ...GOOD_STATS,
      labels: { count: 21649, count_from_ai: 649 },
      validations: { combined: { total_validations: 40000 }, human: { total_validations: 32747 },
        ai: { total_validations: 7253 } },
    });
    expect(labelsCell()).toBe('21000');
    expect(validationsCell()).toBe('32747');
    expect(aiShares()).toEqual(['+649 by AI', '+7.3K by AI']);
  });

  test('keeps a decimal for a distance that is under ten in the reader\'s own units', async () => {
    const stats = { ...GOOD_STATS, km_mapped: 12 };
    await clickCity(stats);
    expect(distanceCell()).toBe('12 km');

    // Twelve kilometers is under eight miles, so an imperial reader gets the decimal a metric one does not.
    useUtil({
      isMetric: () => false,
      longDistanceToString: (km, precision = 0) => `${(km / 1.609344).toFixed(precision)} mi`,
    });
    await clickCity(stats);
    expect(distanceCell()).toBe('7.5 mi');
  });

  // The regression itself: with the pre-restructure flat shape, validations.combined is undefined, so the cell
  // falls back to 0 while labels/distance still populate — exactly the reported #4591 symptom. If the code ever
  // reverts to reading the flat `validations.total_validations`, the assertion above fails against GOOD_STATS.
  test('the removed flat validations shape renders 0 (documents the #4591 symptom)', async () => {
    await clickCity(OLD_FLAT_STATS);
    expect(validationsCell()).toBe('0');
    expect(labelsCell()).toBe('21649');
  });

  // /v3/api/cities withholds the url for a deployment that isn't publicly launched (#5259). Building the stats
  // request from it unconditionally would fetch the relative path "null/v3/api/overallStats" against whichever
  // origin is serving /cities — a 404 and a console error on every click of a private city's dot.
  describe('a deployment whose url the API withheld (#5259)', () => {
    const PRIVATE = { url: null, visibility: 'private' };

    test('makes no stats request at all', async () => {
      await clickCity(GOOD_STATS, PRIVATE);
      expect(window.fetch).not.toHaveBeenCalled();
    });

    test('drops the stats grid rather than showing placeholder dashes', async () => {
      await clickCity(GOOD_STATS, PRIVATE);
      expect(lastPopupContent.querySelector('.popup-stats-grid')).toBeNull();
    });

    test('replaces the explore link with the private-deployment message', async () => {
      await clickCity(GOOD_STATS, PRIVATE);
      expect(lastPopupContent.querySelector('.popup-link')).toBeNull();
      expect(lastPopupContent.querySelector('.popup-private-message').textContent)
        .toBe('common:cities-map.private-deployment');
    });

    // The client keys off the url, not off `visibility`, so a status value neither side has seen before can't
    // leave it rendering href="null/explore" on the public cities map.
    test('withholds the link for an unrecognized visibility too, whenever the url is absent', async () => {
      await clickCity(GOOD_STATS, { url: null, visibility: 'beta' });
      expect(window.fetch).not.toHaveBeenCalled();
      expect(lastPopupContent.querySelector('.popup-link')).toBeNull();
    });
  });
});
