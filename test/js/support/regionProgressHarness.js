/**
 * Shared fixtures for the Label Map's neighborhood-progress suites (#6150): the two measures, a handful of
 * neighborhoods, the sidebar markup `filterSidebar.scala.html` renders for the views, and a `mapboxgl` stand-in whose
 * popups land in the document, so a suite can read and press what a reader would.
 */

import { vi } from 'vitest';
import { mockModule } from '../loader.js';
import { FakeLngLatBounds } from '../lngLatBoundsStub.js';
import { FakeMap } from './psMapHarness.js';

export const EXPLORED = { name: 'explored', rateField: 'rate' };
export const UP_TO_DATE = { name: 'uptodate', rateField: 'up_to_date_rate' };
export const MEASURES = [EXPLORED, UP_TO_DATE];

/**
 * A neighborhood's properties as `addRegionsToMap` leaves them.
 * @param {number} id - The region id.
 * @param {string} name - Its name.
 * @param {number} rate - Share explored, 0 to 1.
 * @param {object} [more]
 * @param {number} [more.total=10000] - Street length in meters.
 * @param {number} [more.outdated=0] - Meters explored on imagery since replaced.
 * @returns {object} The properties.
 */
export function region(id, name, rate, { total = 10000, outdated = 0 } = {}) {
  const completed = total * rate;
  return {
    region_id: id,
    name,
    total_distance_m: total,
    completed_distance_m: completed,
    outdated_distance_m: outdated,
    rate,
    up_to_date_rate: total > 0 ? Math.max(0, completed - outdated) / total : 1,
    completionRate: Math.round(rate * 100),
    dist_remaining_converted: (total - completed) / 1000,
  };
}

/**
 * Five neighborhoods: two part explored, one done but half outdated, one done and current, one with no streets.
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

/** Stubs i18next with a `t` that echoes the key and its arguments, so a test reads what was asked for. */
export function stubI18n() {
  mockModule('i18next', () => ({
    default: {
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
 * @param {string} [options.measure='explored'] - The measure whose radio is checked.
 * @returns {string} HTML for `document.body`.
 */
export function sidebarHtml({ view = 'labels', measure = 'explored' } = {}) {
  const views = {
    labels: { defaultStreets: ['unaudited-street'], streetsFromZoom: 15 },
    progress: { defaultStreets: ['outdated-street', 'unaudited-street'], streetsFromZoom: 13.5 },
  };
  const viewRadio = (name) => `
        <label class="ps-segmented__option" for="labelmap-view-${name}">
          <input type="radio" name="labelmap-view" id="labelmap-view-${name}" value="${name}"
                 data-default="${name === 'labels'}" ${name === view ? 'checked' : ''}>
          <span class="ps-segmented__text">${name}</span>
          ${name === 'progress' ? `<span class="ps-segmented__count" id="labelmap-view-count" hidden><span
            class="ps-segmented__count-number" aria-hidden="true"></span><span class="sr-only"></span></span>` : ''}
        </label>`;
  const measureRadio = (m) => `
        <label class="ps-segmented__option" for="labelmap-measure-${m.name}">
          <input type="radio" name="labelmap-measure" id="labelmap-measure-${m.name}" value="${m.name}"
                 data-rate-field="${m.rateField}" ${m.name === measure ? 'checked' : ''}
                 data-default="${m.name === 'explored'}">
        </label>`;
  return `
    <div id="filter-sidebar" class="filter-sidebar" data-map-view="${view}" data-map-views='${JSON.stringify(views)}'>
      <button type="button" id="filter-sidebar-close"></button>
      <section class="filter-sidebar__section filter-sidebar__view">
        <div class="ps-segmented" role="radiogroup">${viewRadio('labels')}${viewRadio('progress')}</div>
        <p class="sr-only" id="labelmap-view-status" role="status"></p>
      </section>
      <section class="filter-sidebar__section ps-region-progress" data-map-view-only="progress">
        <div class="ps-region-progress__measure" hidden>
          <div class="ps-segmented ps-segmented--small" role="radiogroup">${MEASURES.map(measureRadio).join('')}</div>
        </div>
        <h2 id="labelmap-progress-heading">Needs help most</h2>
        <p class="ps-region-progress__note"></p>
        <ol class="ps-region-progress__list"></ol>
        <button type="button" class="ps-region-progress__more" aria-expanded="false" hidden></button>
      </section>
    </div>
    <div id="map"></div>`;
}

/** A popup that lives in the document while open, as Mapbox's does. */
export class DomPopup {
  /** @param {object} [options] - What `new mapboxgl.Popup` was given. */
  constructor(options = {}) {
    this.options = options;
    this.lngLat = null;
    this.open = false;
    this.root = document.createElement('div');
    this.root.className = `mapboxgl-popup ${options.className ?? ''}`.trim();
    this.body = document.createElement('div');
    this.body.className = 'mapboxgl-popup-content';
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

  getPaintProperty(layer, name) { return this.paint[`${layer}.${name}`] ?? this.layers[layer]?.paint?.[name]; }

  addLayer(layer, before) { this.layers[layer.id] = { ...layer, before }; }

  moveLayer(id, before) { this.moves.push({ id, before }); }

  removeControl(control) { this.removed.push(control); control.onRemove?.(); }

  addControl(control, position) { super.addControl(control, position); document.body.append(control.onAdd(this)); }

  panBy(offset, options) { this.pans.push({ offset, options }); }

  once(event, handler) { (this.handlers[`once:${event}`] ??= []).push(handler); }

  queryRenderedFeatures(_at, { layers }) {
    return layers.flatMap((id) => this.rendered[id] ?? []);
  }
}

/**
 * Replaces `mapboxgl` with one whose maps record and whose popups are in the document.
 * @returns {{popups: DomPopup[]}} Every popup made since, oldest first.
 */
export function stubMapbox() {
  const popups = [];
  mockModule('frontend/js/common/mapboxgl.js', () => ({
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
