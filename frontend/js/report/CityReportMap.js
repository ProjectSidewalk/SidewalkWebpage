/**
 * The city reports page's map (#6041): every neighborhood as a shape over the city's own tile archive, colored by the
 * page's lens, as the neighborhood reports draw their maps, so a view costs no billable Google or Mapbox call.
 *
 * It draws the shared state and writes the pointer's hover and click back to it; it never talks to the table. The table
 * is the page's keyboard and screen-reader path to the same neighborhoods, so the canvas is a picture to point at.
 * Hovering a shape previews it in the page's panel (pages/reports.js draws that); a click selects it.
 */

import * as maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import { Protocol } from 'pmtiles';
import i18next from 'i18next';
import { MinimapBasemapStyle } from '../explore/navigation/MinimapBasemapStyle.js';
import { ScoreRamp } from '../common/scoreRamp.js';
import { util } from '../common/utilities.js';
import '../common/utilitiesSidewalk.js';

// MapLibre looks for its worker beside its own file, which in the bundle is this chunk; this is the one Vite built.
maplibregl.setWorkerUrl(maplibreWorkerUrl);

const SOURCE = 'reports-regions';
const FILL_LAYER = 'reports-regions-fill';
const OUTLINE_LAYER = 'reports-regions-outline';
const HIGHLIGHT_LAYER = 'reports-regions-highlight';
const NAME_LAYER = 'reports-regions-names';
// A faded neighborhood stays visible, so the reader keeps their bearings, and can still be picked.
const FADED_OPACITY = 0.15;

/**
 * @param {string} name - A design token.
 * @returns {string} Its color.
 */
function token(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

/**
 * @param {string} hex - `#rrggbb`.
 * @returns {number[]} Its red, green and blue, 0 to 255.
 */
function rgb(hex) {
  const h = hex.replace('#', '');
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
}

/**
 * A color between two, linear in sRGB as MapLibre interpolates.
 * @param {string} from - `#rrggbb` at 0.
 * @param {string} to - `#rrggbb` at 1.
 * @param {number} t - Where between them, clamped to 0 to 1.
 * @returns {string} `#rrggbb`.
 */
function mix(from, to, t) {
  const f = Math.min(1, Math.max(0, t));
  const [a, b] = [rgb(from), rgb(to)];
  return `#${a.map((c, i) => Math.round(c + (b[i] - c) * f).toString(16).padStart(2, '0')).join('')}`;
}

/**
 * @typedef {object} CityReportMapRow
 * @property {number} id
 * @property {boolean} scored
 * @property {boolean} hasStreets
 * @property {?number} score - 0 to 1.
 * @property {?number} completion - 0 to 1; null with no streets.
 * @property {?string} topType - The type, or grade, that lowers its score most.
 */

/**
 * The color of something that lowers a score: a label type's own, or grade's, which is no label type.
 * @param {string} type - A label type, or `gradeKey`.
 * @param {string} gradeKey - What the server calls grade among the causes.
 * @returns {string} A color.
 */
export function causeColor(type, gradeKey) {
  return type === gradeKey ? token('--color-grade-term') : util.misc.getLabelColors(type);
}

/**
 * The color a neighborhood wears under a lens. Exported for its tests.
 * @param {CityReportMapRow} row
 * @param {import('./CityReportState.js').CityReportLens} lens
 * @param {string} [gradeKey] - What the server calls grade among the causes.
 * @returns {string} A color.
 */
export function regionColor(row, lens, gradeKey = '') {
  const none = token('--color-neutral-200');
  if (lens === 'score') return row.scored ? ScoreRamp.at(row.score) : none;
  if (lens === 'explored') {
    if (!row.hasStreets) return none;
    return mix(token('--color-explored-ramp-low'), token('--color-explored-ramp-high'), row.completion);
  }
  return row.topType ? causeColor(row.topType, gradeKey) : none;
}

let archiveProtocolAdded = false;

export class CityReportMap {
  /** @type {maplibregl.Map} */
  #map;
  /** @type {import('./CityReportState.js').CityReportState} */
  #state;
  /** @type {CityReportMapRow[]} */
  #rows;
  #loaded = false;
  /** @type {string} */
  #gradeKey;

  /**
   * @param {HTMLElement} container - Where the map goes.
   * @param {object} options - What it draws.
   * @param {{tilesUrl: ?string, glyphsUrl: string}} options.basemap - The city's tile archive and glyphs.
   * @param {GeoJSON.FeatureCollection} options.regions - The `/regions` polygons (`region_id`, `name`).
   * @param {CityReportMapRow[]} options.rows - The page's neighborhoods; a polygon with no row isn't drawn.
   * @param {import('./CityReportState.js').CityReportState} options.state - The page's shared state.
   * @param {string} options.gradeKey - What the server calls grade among the causes.
   */
  constructor(container, { basemap, regions, rows, state, gradeKey }) {
    this.#state = state;
    this.#gradeKey = gradeKey;
    this.#rows = rows;
    const ids = new Set(rows.map((r) => r.id));
    const features = regions.features.filter((f) => ids.has(f.properties.region_id));
    const shown = /** @type {GeoJSON.FeatureCollection} */ ({ type: 'FeatureCollection', features });
    const bounds = CityReportMap.#boundsOf(features);

    if (basemap.tilesUrl && !archiveProtocolAdded) {
      // `metadata` carries the archive's OpenStreetMap credit to the attribution control.
      maplibregl.addProtocol('pmtiles', new Protocol({ metadata: true }).tile);
      archiveProtocolAdded = true;
    }
    const tilesUrl = basemap.tilesUrl ? `pmtiles://${new URL(basemap.tilesUrl, window.location.href).href}` : null;
    this.#map = new maplibregl.Map({
      container,
      style: /** @type {import('maplibre-gl').StyleSpecification} */ (
        MinimapBasemapStyle.build(bounds[0][1], i18next.language, tilesUrl, basemap.glyphsUrl)),
      bounds,
      fitBoundsOptions: { padding: 16 },
      maxZoom: 18,
      // A map mid-page must not take the page's scroll. With a mouse the wheel scrolls the page, never the map, so
      // there's no "use ⌘ + scroll" overlay; zooming is the buttons, a double-click or a pinch. On a touch screen one
      // finger scrolls the page and two pan and zoom: MapLibre's cooperative gestures, whose hint says so on a
      // one-finger drag. Turning off dragPan instead would turn off touch panning with it.
      scrollZoom: false,
      cooperativeGestures: util.isMobile(),
      locale: {
        'Map.Title': container.getAttribute('aria-label') ?? '',
        'CooperativeGesturesHandler.MobileHelpText': i18next.t('report:map.gesture-touch'),
      },
      dragRotate: false,
      touchPitch: false,
      pitchWithRotate: false,
      maxPitch: 0,
      attributionControl: false,
    });
    this.#map.touchZoomRotate.disableRotation();
    this.#map.keyboard.disableRotation();
    this.#map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
    this.#map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-right');
    this.#map.once('load', () => {
      this.#addLayers(shown, Boolean(tilesUrl));
      this.#bindPointer();
      this.#loaded = true;
      this.#paint();
    });
    state.subscribe((current, change) => {
      if (this.#loaded) this.#paint(change.type);
    });
  }

  /**
   * @param {GeoJSON.Feature[]} features - Polygons and multipolygons.
   * @returns {[[number, number], [number, number]]} The box around them, or the whole world for none.
   */
  static #boundsOf(features) {
    let [minX, minY, maxX, maxY] = [Infinity, Infinity, -Infinity, -Infinity];
    const visit = (coords) => {
      if (typeof coords[0] === 'number') {
        minX = Math.min(minX, coords[0]);
        minY = Math.min(minY, coords[1]);
        maxX = Math.max(maxX, coords[0]);
        maxY = Math.max(maxY, coords[1]);
      } else {
        for (const c of coords) visit(c);
      }
    };
    for (const f of features) visit(/** @type {any} */ (f.geometry).coordinates);
    return Number.isFinite(minX) ? [[minX, minY], [maxX, maxY]] : [[-180, -60], [180, 75]];
  }

  /**
   * The fill, its outline and, where the archive has glyphs, the neighborhoods' names, bottom to top.
   * @param {GeoJSON.FeatureCollection} regions
   * @param {boolean} hasGlyphs - Whether names can be drawn: a background-only style carries no glyphs.
   */
  #addLayers(regions, hasGlyphs) {
    this.#map.addSource(SOURCE, { type: 'geojson', data: regions, promoteId: 'region_id' });
    /** @type {(key: string) => import('maplibre-gl').ExpressionSpecification} */
    const flag = (key) => ['boolean', ['feature-state', key], false];
    const faded = flag('faded');
    const hovered = flag('hover');
    const selected = flag('selected');
    const asphalt = token('--color-asphalt-500');
    const white = token('--color-neutral-white');
    this.#map.addLayer({
      id: FILL_LAYER,
      type: 'fill',
      source: SOURCE,
      paint: {
        'fill-color': ['to-color', ['coalesce', ['feature-state', 'color'], token('--color-neutral-200')]],
        'fill-opacity': ['case', faded, FADED_OPACITY, hovered, 0.95, 0.75],
      },
    });
    this.#map.addLayer({
      id: OUTLINE_LAYER,
      type: 'line',
      source: SOURCE,
      paint: {
        'line-color': white,
        'line-width': 1.2,
        'line-opacity': ['case', faded, 0.4, 1],
      },
    });
    // Its own layer above every white edge: in one layer a neighbor drawn later paints over the shared border. A hover
    // is a hairline so a preview never reads as a second selection.
    this.#map.addLayer({
      id: HIGHLIGHT_LAYER,
      type: 'line',
      source: SOURCE,
      paint: {
        'line-color': asphalt,
        'line-width': ['case', selected, 3.5, hovered, 1.5, 0],
        'line-opacity': ['case', ['any', selected, hovered], 1, 0],
      },
    });
    if (hasGlyphs) {
      this.#map.addLayer({
        id: NAME_LAYER,
        type: 'symbol',
        source: SOURCE,
        minzoom: 12,
        layout: { 'text-field': ['get', 'name'], 'text-size': 12, 'text-font': ['Noto Sans Regular'] },
        paint: {
          'text-color': asphalt,
          'text-halo-color': white,
          'text-halo-width': 1.5,
          'text-opacity': ['case', faded, 0.3, 1],
        },
      });
    }
  }

  /**
   * The pointer's hover and click on a neighborhood go to the state, which redraws the map and the table alike. The
   * page previews a hovered one in its panel and keeps a clicked one there.
   */
  #bindPointer() {
    this.#map.on('mousemove', FILL_LAYER, (e) => {
      this.#map.getCanvas().style.cursor = 'pointer';
      const id = e.features?.[0]?.id;
      if (typeof id === 'number') this.#state.hover(id, 'Map');
    });
    this.#map.on('mouseleave', FILL_LAYER, () => {
      this.#map.getCanvas().style.cursor = '';
      this.#state.hover(null, 'Map');
    });
    this.#map.on('click', FILL_LAYER, (e) => {
      const id = e.features?.[0]?.id;
      if (typeof id === 'number') this.#state.select(id, 'Map');
    });
  }

  /**
   * Brings every neighborhood's feature-state in line with the page's state.
   * @param {?string} [changeType] - What changed, to skip recoloring on a hover; all of it when absent.
   */
  #paint(changeType) {
    const recolor = !changeType || changeType === 'lens';
    for (const row of this.#rows) {
      const featureState = {
        faded: !this.#state.inFilter(row.id),
        hover: row.id === this.#state.hovered,
        selected: row.id === this.#state.selected,
        ...(recolor ? { color: regionColor(row, this.#state.lens, this.#gradeKey) } : {}),
      };
      this.#map.setFeatureState({ source: SOURCE, id: row.id }, featureState);
    }
  }
}
