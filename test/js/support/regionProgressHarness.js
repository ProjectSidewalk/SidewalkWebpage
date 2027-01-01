/**
 * Shared fixtures for the Label Map's neighborhood-progress suites (#6150): a handful of neighborhoods, the sidebar
 * markup `filterSidebar.scala.html` renders for the views, and a `maplibregl` stand-in whose
 * popups land in the document, so a suite can read and press what a reader would.
 */

import { vi } from 'vitest';
import { mockModule } from '../loader.js';
import { FakeLngLatBounds } from '../lngLatBoundsStub.js';
import { FakeMap } from './psMapHarness.js';

/**
 * A neighborhood's properties as `addRegionsToMap` leaves them, with the flag and the percent shaped as the backend
 * reports them (`NamedRegionCompletion`): work is left from ten meters up, and the percent reads 100 exactly when
 * none is, 99 at most otherwise; the same pair again counting only the length on current imagery. The pages only
 * read the fields, so this is a fixture's stand-in, not a rule.
 * @param {number} id - The region id.
 * @param {string} name - Its name.
 * @param {number} rate - Share explored, 0 to 1.
 * @param {object} [more]
 * @param {number} [more.total=10000] - Street length in meters.
 * @param {number} [more.outdated=0] - Meters explored on imagery since replaced.
 * @param {boolean} [more.report=true] - Whether the backend sent a link to the neighborhood's report.
 * @returns {object} The properties.
 */
export function region(id, name, rate, { total = 10000, outdated = 0, report = true } = {}) {
  const completed = total * rate;
  const needsExploring = total > 0 && total - completed >= 10;
  const current = Math.max(0, completed - Math.max(0, outdated));
  const needsCurrent = total > 0 && total - current >= 10;
  return {
    region_id: id,
    name,
    total_distance_m: total,
    completed_distance_m: completed,
    outdated_distance_m: outdated,
    current_imagery_distance_m: current,
    explored_percent: needsExploring ? Math.min(99, Math.round(rate * 100)) : 100,
    needs_exploring: needsExploring,
    current_imagery_percent: needsCurrent ? Math.min(99, Math.round((100 * current) / total)) : 100,
    needs_current_imagery: needsCurrent,
    completionRate: rate * 100,
    dist_remaining_converted: (total - completed) / 1000,
    ...(report ? { report_url: `/report/neighborhood/${id}` } : {}),
  };
}

/**
 * Five neighborhoods: two part explored, one explored with half of it on older imagery, one done, one with no
 * streets.
 * @returns {object[]} Their properties.
 */
export function regionProps() {
  return [
    region(1, 'Cedar Lane', 0.64, { outdated: 1400 }),
    region(2, 'Argonne Park', 0.2),
    region(3, 'Phelps Park', 1, { outdated: 5000 }),
    region(4, 'Windsor Park', 1),
    region(5, 'The Reservoir', 1, { total: 0 }),
  ];
}

/**
 * The neighborhoods as the GeoJSON the map draws: unit squares side by side, region n spanning lng n to n + 1.
 * @param {object[]} [props] - Their properties.
 * @returns {{type: 'FeatureCollection', features: object[]}}
 */
export function regionCollection(props = regionProps()) {
  return {
    type: 'FeatureCollection',
    features: props.map((p) => ({
      type: 'Feature',
      properties: p,
      geometry: {
        type: 'Polygon',
        coordinates: [[
          [p.region_id, 0], [p.region_id + 1, 0], [p.region_id + 1, 1], [p.region_id, 1], [p.region_id, 0],
        ]],
      },
    })),
  };
}

/**
 * Stubs i18next with a `t` that echoes the key and its arguments, so a test reads what was asked for.
 * @param {object} [more] - Anything else of i18next's the code under test reaches for.
 */
export function stubI18n(more = {}) {
  mockModule('i18next', () => ({
    default: {
      ...more,
      language: 'en',
      t: (key, opts) => {
        const bare = key.replace(/^[a-z]+:/, '');
        const args = Object.entries(opts || {}).filter(([k]) => k !== 'interpolation');
        return args.length === 0 ? bare : `${bare} ${args.map(([k, v]) => `${k}=${v}`).join(' ')}`;
      },
    },
  }));
}

/**
 * The sidebar markup for the two views, as the Twirl template renders it.
 * @param {object} [options]
 * @param {string} [options.view='labels'] - The view the page opened on.
 * @returns {string} HTML for `document.body`.
 */
export function sidebarHtml({ view = 'labels' } = {}) {
  const views = {
    labels: { defaultStreets: ['unaudited-street'], streetsFromZoom: 15 },
    progress: { defaultStreets: ['outdated-street', 'unaudited-street'], streetsFromZoom: 13.5 },
  };
  const viewRadio = (name) => `
        <label class="ps-segmented__option" for="labelmap-view-${name}">
          <input type="radio" name="labelmap-view" id="labelmap-view-${name}" value="${name}"
                 data-default="${name === 'labels'}" ${name === view ? 'checked' : ''}>
          <span class="ps-segmented__text">${name}</span>
        </label>`;
  return `
    <div id="filter-sidebar" class="filter-sidebar" data-map-view="${view}" data-map-views='${JSON.stringify(views)}'>
      <button type="button" id="filter-sidebar-close"></button>
      <section class="filter-sidebar__section filter-sidebar__view">
        <div class="ps-segmented" role="radiogroup">${viewRadio('labels')}${viewRadio('progress')}</div>
        <p class="sr-only" id="labelmap-view-status" role="status"></p>
      </section>
      <section class="filter-sidebar__section ps-region-progress" data-map-view-only="progress">
        <h2 id="labelmap-progress-heading">Needs help most</h2>
        <p class="ps-region-progress__note"></p>
        <div class="ps-region-progress__find" hidden>
          <label class="sr-only" for="labelmap-progress-find">Find a neighborhood</label>
          <input type="text" class="ps-input ps-region-progress__find-input" id="labelmap-progress-find">
          <button type="button" class="ps-region-progress__find-clear" hidden></button>
        </div>
        <p class="ps-region-progress__empty" hidden>No neighborhood matches</p>
        <ol class="ps-region-progress__list"></ol>
        <button type="button" class="ps-region-progress__more" aria-expanded="false" hidden></button>
      </section>
    </div>
    <div id="map"></div>`;
}

/** A popup that lives in the document while open, as MapLibre's does. */
export class DomPopup {
  /** @param {object} [options] - What `new maplibregl.Popup` was given. */
  constructor(options = {}) {
    this.options = options;
    this.lngLat = null;
    this.open = false;
    this.root = document.createElement('div');
    this.root.className = `maplibregl-popup ${options.className ?? ''}`.trim();
    this.body = document.createElement('div');
    this.body.className = 'maplibregl-popup-content';
    this.root.append(this.body);
  }

  setLngLat(lngLat) { this.lngLat = lngLat; return this; }

  setDOMContent(node) { this.body.replaceChildren(node); return this; }

  setText(text) { this.body.textContent = text; return this; }

  addTo() { document.body.append(this.root); this.open = true; return this; }

  remove() { this.root.remove(); this.open = false; return this; }

  getElement() { return this.open ? this.root : undefined; }
}

/** The recording map, plus what the progress layer asks of a real one. */
export class ProgressMap extends FakeMap {
  constructor(options) {
    super(options);
    this.zoom = 12;
    this.moves = [];
    this.pans = [];
    this.removed = [];
    this.style = { layers: [] };
    /** What `queryRenderedFeatures` answers, per layer id. */
    this.rendered = {};
    this.canvas = document.createElement('canvas');
    this.canvas.focus = vi.fn();
    /** Whether a drag or a flight is under way. */
    this.moving = false;
    // jsdom lays nothing out, and the tooltip turns around near the map's edges.
    Object.defineProperty(this.container, 'clientWidth', { value: 1000, configurable: true });
    Object.defineProperty(this.container, 'clientHeight', { value: 600, configurable: true });
  }

  isMoving() { return this.moving; }

  getZoom() { return this.zoom; }

  getStyle() { return this.style; }

  getSource(id) {
    const source = this.sources[id];
    return source && { setData: (data) => { source.data = data; } };
  }

  getPaintProperty(layer, name) { return this.paint[`${layer}.${name}`] ?? this.layers[layer]?.paint?.[name]; }

  addLayer(layer, before) { this.layers[layer.id] = { ...layer, before }; }

  moveLayer(id, before) { this.moves.push({ id, before }); }

  getLayoutProperty(layer, name) { return this.layout[`${layer}.${name}`] ?? this.layers[layer]?.layout?.[name]; }

  removeControl(control) { this.removed.push(control); control.onRemove?.(); }

  addControl(control, position) { super.addControl(control, position); document.body.append(control.onAdd(this)); }

  panBy(offset, options) { this.pans.push({ offset, options }); }

  once(event, handler) { (this.handlers[`once:${event}`] ??= []).push(handler); }

  off(event, handler) { this.handlers[event] = (this.handlers[event] ?? []).filter((fn) => fn !== handler); }

  queryRenderedFeatures(_at, { layers }) {
    return layers.flatMap((id) => this.rendered[id] ?? []);
  }
}

/**
 * Answers the neighborhood card's request for imagery age (`/regions/:regionId/imageryAge`), which it makes every
 * time it opens.
 * @param {Record<number, object>} [byRegion] - The answer for each region id; any other region gets a 404, which
 *     the card takes as nothing to show.
 * @returns {import('vitest').Mock} The `fetch` stand-in, to read what was asked.
 */
export function stubImageryAge(byRegion = {}) {
  const fetched = vi.fn((url) => {
    const age = byRegion[Number(String(url).match(/^\/regions\/(\d+)\/imageryAge$/)?.[1])];
    return Promise.resolve({ ok: age !== undefined, json: () => Promise.resolve(age) });
  });
  window.fetch = fetched;
  return fetched;
}

/**
 * Replaces `maplibregl` with one whose maps record and whose popups are in the document.
 * @returns {{popups: DomPopup[]}} Every popup made since, oldest first.
 */
export function stubMapLibre() {
  const popups = [];
  mockModule('frontend/js/common/maplibregl.js', () => ({
    default: {
      Popup: class extends DomPopup {
        constructor(options) { super(options); popups.push(this); }
      },
      LngLatBounds: FakeLngLatBounds,
    },
  }));
  return { popups };
}

/**
 * A map with the layers `addRegionsToMap` leaves on it.
 * @returns {ProgressMap}
 */
export function mapWithRegions() {
  const map = new ProgressMap();
  map.addSource('region-polygons', { type: 'geojson' });
  map.addLayer({
    id: 'region-polygons',
    type: 'fill',
    paint: { 'fill-color': 'grey', 'fill-opacity': 0.1, 'fill-outline-color': 'x' },
  });
  map.addLayer({ id: 'region-polygons-outline', type: 'line', paint: {} });
  return map;
}
