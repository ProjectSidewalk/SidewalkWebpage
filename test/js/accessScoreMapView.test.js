/**
 * Tests for the AccessScore map view's neighborhood coloring (#6151): what the region source carries, which fill and
 * hatch each coloring paints, and what the legend marks. The map library is a fake that records what it was given, so
 * these read the paint the tool asks for; how it looks on a real map is test/e2e/access-score.spec.js's job.
 */

import fs from 'fs';
import path from 'path';
import { loadModules, mockModule, REPO_ROOT } from './loader.js';

mockModule('i18next', () => ({ default: {
  language: 'en', exists: () => true, t: (key, { limit = '' } = {}) => `${key}${limit && ` limit=${limit}`}`,
} }));
const tooltipRemoved = vi.fn();
/** Where the tooltip was last put, and what it showed. */
const tooltipShown = { lngLat: null, html: null };
mockModule('frontend/js/common/maplibregl.js', () => {
  class LngLatBounds {
    extend() { return this; }
  }
  class Popup {
    remove() { tooltipRemoved(); return this; }
    setLngLat(lngLat) { tooltipShown.lngLat = lngLat; return this; }
    setHTML(html) { tooltipShown.html = html; return this; }
    addTo() { return this; }
  }
  return { default: { LngLatBounds, Popup } };
});

const FIXTURE = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'test/fixtures/accessScoreParity.json'), 'utf8'));
const SHARE_BREAKS = [0.05, 0.15, 0.3, 0.5];
const CONFIG = {
  ...FIXTURE.config,
  min_region_completion: 0.8,
  grade: {
    // Not the engine's own, so a literal 5% in the legend's title shows up here.
    walking_surface_limit: 0.04, ramp_limit: 1 / 12, map_class_breaks: [1 / 48, 0.05, 1 / 12, 0.125],
    sources: [{ dem_source: 'dem', title: 'DEM', credit: 'Elevation: DEM', licence: '', url: null, street_count: 4,
      confidence: 'high' }],
    region_steep_share_class_breaks: SHARE_BREAKS, region_min_grade_coverage: 0.5,
  },
};
const CREDIT = 'Elevation: DEM';

/** A 100 m street, graded where `over5` says how many of its meters are steep. */
const street = (id, region, over5 = null) => ({
  type: 'Feature',
  geometry: { type: 'LineString', coordinates: [[0, 0], [1, 1]] },
  properties: {
    street_edge_id: id, region_id: region, audit_count: 1, length_meters: 100, severity_counts: {},
    tag_adjustments: {}, cluster_counts: {},
    ...(over5 === null ? {} : {
      mean_grade: 0.06, max_grade: 0.09, net_grade: 0.05, meters_over_5pct: over5, meters_over_8pct: 0,
      grade_confidence: 'high', grade_quality: 'measured', dem_source: 'dem',
    }),
  },
});
/** 1: explored, 20% steep. 2: explored, but a third graded. 3: graded in full, 60% steep, barely explored. */
const STREETS = { type: 'FeatureCollection', features: [
  street(1, 1, 20), street(2, 2, 10), street(3, 2), street(4, 2), street(5, 3, 60),
] };
const REGIONS = { type: 'FeatureCollection', features: [1, 2, 3].map((id) => ({
  type: 'Feature',
  geometry: { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] },
  properties: { region_id: id, name: `Region ${id}`, unrelated: 'x' },
})) };
const COMPLETION = [[1, 1], [2, 1], [3, 0.1]].map(([id, rate]) => ({
  region_id: id, name: `Region ${id}`, rate, total_distance_m: 100, completed_distance_m: 100 * rate,
}));

/** Records sources, layers, paint and filters, and answers layer events through `fire`. */
class FakeMap {
  sources = {};
  layers = {};
  #handlers = [];
  addSource(id, spec) { this.sources[id] = spec; }
  getSource(id) { return this.sources[id]; }
  removeSource(id) { delete this.sources[id]; }
  addLayer(spec) { this.layers[spec.id] = { ...spec, paint: { ...spec.paint } }; }
  getLayer(id) { return this.layers[id]; }
  removeLayer(id) { delete this.layers[id]; }
  hasImage() { return false; }
  addImage() {}
  addControl(control) { document.body.appendChild(control.onAdd(this)); }
  setPaintProperty(id, name, value) { this.layers[id].paint[name] = value; }
  setLayoutProperty() {}
  setFilter(id, filter) { this.layers[id].filter = filter; }
  setFeatureState() {}
  getCanvas() { return document.createElement('canvas'); }
  padding = { left: 0, top: 0, right: 0, bottom: 0 };
  getPadding() { return this.padding; }
  getContainer() { return { getBoundingClientRect: () => ({ width: 1000, height: 1000 }) }; }
  /** 100 px a degree, origin at the top left, so a position reads straight back as a coordinate. */
  project({ lng, lat }) { return { x: lng * 100, y: lat * 100 }; }
  unproject([x, y]) { return { lng: x / 100, lat: y / 100 }; }
  on(type, layer, handler) { this.#handlers.push({ type, layer, handler }); }
  fire(type, layer, event) {
    for (const h of this.#handlers) if (h.type === type && h.layer === layer) h.handler(event);
  }
}

describe('AccessScoreMapView, neighborhoods by steep share', () => {
  let AccessScoreModel;
  let AccessScoreMapView;
  let setPaddingEdges;
  let map;
  let view;
  let frames;

  beforeAll(async () => {
    ({ AccessScoreModel, AccessScoreMapView, setPaddingEdges } = await loadModules(
      'frontend/js/access-score/AccessScoreModel.js', 'frontend/js/access-score/AccessScoreMapView.js',
      'frontend/js/ps-map/mapPadding.js'));
    for (let i = 1; i <= 5; i++) {
      document.documentElement.style.setProperty(`--color-grade-ramp-${i}`, `#00aa0${i}`);
    }
  });

  beforeEach(() => {
    frames = [];
    vi.stubGlobal('requestAnimationFrame', (cb) => frames.push(cb));
    const ctx = new Proxy({}, { get: () => () => ({}), set: () => true });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(/** @type {any} */ (ctx));
    document.body.innerHTML = '';
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** Runs the pending animation frames, where the scores and the dims are written. */
  const flush = () => { for (const cb of frames.splice(0)) cb(0); };

  function mount(state = {}, options = {}) {
    const model = new AccessScoreModel(CONFIG, STREETS, { type: 'FeatureCollection', features: [] }, COMPLETION,
      { unit: 'regions', ...state });
    map = new FakeMap();
    view = new AccessScoreMapView(/** @type {any} */ (map), {
      model, streets: STREETS, regions: REGIONS, onSelect: () => {}, tooltipHtml: () => null,
      gradeBreaks: CONFIG.grade.map_class_breaks, regionGradeBreaks: SHARE_BREAKS, gradeAttribution: CREDIT,
      ...options,
    });
    flush();
  }

  const shares = () => map.sources['acs-regions'].data.features.map((f) => f.properties.grade_share);
  const fill = () => JSON.stringify(map.layers['acs-regions-fill'].paint['fill-color']);
  const hatched = () => map.layers['acs-regions-hatch'].filter[2][1];
  const title = () => document.querySelector('.ps-map-legend__title').textContent;
  const marked = () => [...document.querySelectorAll('.ps-map-legend__class--here')]
    .map((r) => /** @type {HTMLElement} */ (r).dataset.class);
  const BY_SHARE = /"step",\["get","grade_share"\],"#00aa01"/;

  test('the region source carries each share, -1 under the coverage floor, and the credit, remount included', () => {
    mount();
    for (let pass = 0; pass < 2; pass++) {
      expect(shares()).toEqual([0.2, -1, 0.6]);
      expect(map.sources['acs-regions'].attribution).toBe(CREDIT);
      expect(Object.keys(map.sources['acs-regions'].data.features[0].properties).sort())
        .toEqual(['grade_share', 'name', 'region_id']);
      view.remount();
      flush();
    }
  });

  test('switching the option swaps the fill, and hatches by coverage instead of by exploration', () => {
    mount();
    expect(view.showingRegionGrade).toBe(false);
    expect(fill()).toContain('feature-state');
    expect(hatched()).toEqual([3]);

    view.setShowGrade(true);
    expect(view.showingRegionGrade).toBe(true);
    expect(fill()).toMatch(BY_SHARE);
    expect(hatched()).toEqual([2]);
    expect(title()).toBe('accessscore:grade-share-legend-title limit=4%');
    // A slider move rewrites the scores, and with them the hatch; a basemap swap rebuilds the layers.
    view.applyScores();
    flush();
    expect(hatched()).toEqual([2]);
    view.remount();
    flush();
    expect(fill()).toMatch(BY_SHARE);
    expect(hatched()).toEqual([2]);

    view.setShowGrade(false);
    expect(fill()).toContain('feature-state');
    expect(hatched()).toEqual([3]);
  });

  test('the choice carries over a unit switch, and opens from a link', () => {
    mount({ unit: 'streets', showGrade: true });
    expect([view.showingGrade, view.showingRegionGrade]).toEqual([true, false]);
    view.setUnit('regions');
    expect([view.showingGrade, view.showingRegionGrade]).toEqual([false, true]);
    expect(fill()).toMatch(BY_SHARE);
    expect(hatched()).toEqual([2]);
    mount({ showGrade: true });
    expect(fill()).toMatch(BY_SHARE);
  });

  test.each([[null], [[]]])('with share breaks %j the score fill, its hatch and its legend stay', (breaks) => {
    mount({ showGrade: true }, { regionGradeBreaks: breaks });
    expect(view.showingRegionGrade).toBe(false);
    expect(fill()).toContain('feature-state');
    expect(hatched()).toEqual([3]);
    expect(/** @type {HTMLElement} */ (document.querySelector('.ps-map-legend__grade')).hidden).toBe(true);
  });

  test('with no street classes the streets stay on the score, box ticked or not', () => {
    mount({ unit: 'streets', showGrade: true }, { gradeBreaks: null });
    expect(view.showingGrade).toBe(false);
    expect(JSON.stringify(map.layers['acs-streets'].paint['line-color'])).toContain('feature-state');
  });

  test('a selected region leaves the legend with its unit, since its id means another thing among streets', () => {
    mount();
    const caret = /** @type {HTMLElement} */ (document.querySelector('.ps-map-legend__caret'));
    view.setSelection({ unit: 'regions', id: 1 });
    expect(caret.hidden).toBe(false);
    view.setUnit('streets');
    expect(caret.hidden).toBe(true);
    view.setUnit('regions');
    expect(caret.hidden).toBe(false);
  });

  test.each([
    ['regions', 'acs-regions-fill', 3], ['streets', 'acs-streets', 1],
  ])('switching the option under a resting pointer drops the hover in %s, and the next move builds it afresh',
    (unit, layer, selected) => {
      const onHover = vi.fn();
      const tooltipHtml = vi.fn(() => '<p>card</p>');
      mount({ unit }, { onHover, tooltipHtml });
      const hover = () => map.fire('mousemove', layer, { features: [{ id: 1 }], lngLat: {} });
      view.setSelection({ unit, id: selected });
      hover();
      tooltipRemoved.mockClear();

      view.setShowGrade(true);
      expect(tooltipRemoved).toHaveBeenCalled();
      expect(onHover).toHaveBeenLastCalledWith(null);
      // The legend falls back to the selection, in the classes now showing.
      expect(marked()).toEqual(unit === 'regions' ? ['4'] : []);
      hover();
      expect(tooltipHtml).toHaveBeenCalledTimes(2);
      expect(marked()).toEqual(unit === 'regions' ? ['2'] : []);
    });

  test('hover and selection mark the share\'s class, the hatch row for too little data, and nothing at rest', () => {
    mount({ showGrade: true });
    const hover = (id) => map.fire('mousemove', 'acs-regions-fill', { features: [{ id }], lngLat: {} });
    expect(marked()).toEqual([]);
    hover(1);
    expect(marked()).toEqual(['2']);
    hover(2);
    expect(marked()).toEqual(['-1']);
    map.fire('mouseleave', 'acs-regions-fill', {});
    expect(marked()).toEqual([]);
    view.setSelection({ unit: 'regions', id: 3 });
    expect(marked()).toEqual(['4']);
    view.setDark(true);
    expect(marked()).toEqual(['4']);
    view.setSelection(null);
    expect(marked()).toEqual([]);
  });

  test('a ranked row\'s card sits at its neighborhood\'s center, pulled clear of the drawer, and comes down on null '
    + '(#6152)', () => {
    mount({}, { tooltipHtml: ({ id }) => `card ${id}` });
    view.showRegionCard(1);
    expect(tooltipShown.html).toBe('card 1');
    expect(tooltipShown.lngLat).toEqual({ lng: 0.5, lat: 0.5 });
    // A drawer 200 px wide on the left: the card moves right to stay in the part of the map a reader can see.
    map.padding = { left: 200, top: 0, right: 0, bottom: 0 };
    view.showRegionCard(2);
    expect(tooltipShown.lngLat).toEqual({ lng: 2.08, lat: 0.5 });
    tooltipRemoved.mockClear();
    tooltipShown.html = null;
    view.showRegionCard(null);
    view.showRegionCard(99);
    expect(tooltipRemoved).toHaveBeenCalledTimes(2);
    expect(tooltipShown.html).toBeNull();
  });

  test('a fly to a neighborhood fits it inside the padding the map is heading for, and lands padded (#6152)', () => {
    mount();
    // The panel's padding has been asked for but not drawn yet: the camera is mid-move, so the ease waits.
    map.isMoving = () => true;
    map.once = vi.fn();
    map.cameraForBounds = vi.fn(() => ({ center: { lng: 0.5, lat: 0.5 }, zoom: 13, bearing: 0 }));
    map.flyTo = vi.fn();
    setPaddingEdges(map, { left: 300, right: 420, bottom: 120 });
    expect(map.getPadding().right).toBe(0);
    view.flyToRegion(1);
    expect(map.cameraForBounds).toHaveBeenCalledWith(expect.anything(), {
      padding: { top: 40, right: 460, bottom: 160, left: 340 }, absolutePadding: true, maxZoom: 15,
    });
    expect(map.flyTo).toHaveBeenCalledWith({
      center: { lng: 0.5, lat: 0.5 }, zoom: 13, bearing: 0, padding: { top: 0, right: 420, bottom: 120, left: 300 },
    });
    // A neighborhood the map has no polygon for, or one no zoom fits, flies nowhere.
    map.flyTo.mockClear();
    view.flyToRegion(99);
    map.cameraForBounds.mockReturnValue(undefined);
    view.flyToRegion(1);
    expect(map.flyTo).not.toHaveBeenCalled();
  });
});
