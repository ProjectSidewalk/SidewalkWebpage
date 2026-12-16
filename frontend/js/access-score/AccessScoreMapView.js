/**
 * The AccessScore tool's map layers: streets as score-colored lines, regions as a score choropleth with a
 * hatch for regions below the completion floor, plus hover and selection (#5217).
 *
 * The map owns geometry and paint; the scores live in feature-state. A slider move therefore never re-uploads a
 * source: `applyScores` writes each feature's score as feature-state in one batch per animation frame, and the
 * paint expressions read it through the shared ScoreRamp. Unaudited streets carry no score and fall to the
 * ramp's fallback color, at reduced width and opacity. The score legend lives in the insights dock, which also
 * receives every hover through `onHover`.
 *
 * The same street lines can be colored by slope instead (#5223). A street's grade never changes with the sliders,
 * so it travels as a source property rather than feature-state, and the switch is three paint properties. Slope
 * comes from an elevation model, not from labels, so in that mode an unaudited street is drawn as boldly as any other.
 * The same choice colors the regions by the share of their street length that is steep (#6151), carried on the region
 * source for the same reason; the hatch then stands for too little grade data rather than too little exploring.
 *
 * A dark basemap takes a second chrome palette and the ramp's dark stepping. A basemap swap is `map.setStyle`,
 * which drops every source, layer, image and feature-state the tool added, so `remount` rebuilds them from the
 * kept inputs; the pointer handlers survive because MapLibre keys them by layer id, not by layer object.
 */

import maplibregl from '../common/maplibregl.js';
import { ScoreRamp } from '../common/scoreRamp.js';
import { AccessScoreMapLegend } from './AccessScoreMapLegend.js';
import { AccessScoreGradeRamp } from '../common/AccessScoreGradeRamp.js';
import { boundsCenter, geometryBounds } from '../common/geoBounds.js';
import { BasemapStyle } from '../ps-map/BasemapStyle.js';
import { paddingTarget } from '../ps-map/mapPadding.js';
/** @typedef {import('./AccessScoreModel.js').AccessScoreModel} AccessScoreModel */

export class AccessScoreMapView {
  static STREET_SOURCE = 'acs-streets';
  static STREET_LAYER = 'acs-streets';
  static STREET_SELECTED_LAYER = 'acs-streets-selected';
  static REGION_SOURCE = 'acs-regions';
  static REGION_FILL_LAYER = 'acs-regions-fill';
  static REGION_HATCH_LAYER = 'acs-regions-hatch';
  static REGION_OUTLINE_LAYER = 'acs-regions-outline';
  static REGION_LABEL_LAYER = 'acs-regions-labels';
  static HATCH_IMAGE = 'acs-hatch';
  /** Pixels of map kept around a region a fly frames, inside whatever the overlays already cover. */
  static REGION_FIT_MARGIN = 40;

  #map;
  /** @type {AccessScoreModel} */
  #model;
  #onSelect;
  #onHover;
  #tooltipHtml;
  #clickClaimed;
  #hoverClaimed;
  #unit;
  #hover = { source: null, id: null };
  #selected = { unit: null, id: null };
  #tooltip;
  #legend;
  #frame = null;
  #scoresPending = false;
  #dimPending = false;
  /** The ids kept bright by the brush, or null when nothing is dimmed. */
  #brush = null;
  /** Per source, the ids currently carrying `dim: true` in feature-state, so a rewrite touches only the difference. */
  #dimmed = { [AccessScoreMapView.STREET_SOURCE]: new Set(), [AccessScoreMapView.REGION_SOURCE]: new Set() };
  /** Each region's bounding box, for the viewport query. */
  #regionBounds = new Map();
  /** The map chrome's tokens (unscored fills, region outlines and names, the selected street's casing), per basemap. */
  #palette;
  #dark;
  /** The inputs the layers are built from, kept so a basemap swap can rebuild them. */
  #streets;
  #regions;
  #showUnaudited;
  #showGrade;
  /** The ascending grades the slope classes break at, or null where the config publishes none. */
  #gradeBreaks;
  /** The ascending shares of street length the regions' classes break at, or null where they can't be colored so. */
  #regionGradeBreaks;
  /** The elevation models' credit line, as markup, for the map's attribution control. */
  #gradeAttribution;

  /**
   * @param {maplibregl.Map} map - A loaded map.
   * @param {object} options - Data and callbacks.
   * @param {AccessScoreModel} options.model - The scoring model.
   * @param {object} options.streets - The API's street FeatureCollection (geometry + `street_edge_id`, `region_id`,
   *                                   `audit_count`).
   * @param {object} options.regions - The `/regions` polygon FeatureCollection (`region_id`, `name`).
   * @param {Function} options.onSelect - Called with `{unit, id, lngLat}` on a click, or `null` on deselect.
   * @param {Function} [options.onHover] - Called with `{unit, id, score}` as the pointer enters a feature (score
   *                                       null where it has none), and with `null` as it leaves.
   * @param {Function} options.tooltipHtml - Called with `{unit, id}`; returns the hover tooltip's HTML or null.
   * @param {Function} [options.clickClaimed] - Called with the map's click event; return true when something
   *                                            drawn above these layers (a cluster dot) owns the click.
   * @param {Function} [options.hoverClaimed] - Called with the map's mousemove event; return true when something
   *                                            drawn above these layers owns the hover, so only its tooltip shows.
   * @param {boolean} [options.dark=false] - True on a dark basemap.
   * @param {?number[]} [options.gradeBreaks=null] - The ascending grades the slope classes break at
   *                                       (`grade.map_class_breaks`); null leaves the slope coloring unavailable.
   * @param {?number[]} [options.regionGradeBreaks=null] - The ascending shares of street length the neighborhoods'
   *                                       classes break at; null keeps the neighborhoods on the score (#6151).
   * @param {boolean} [options.gradeCoarse=false] - True where the city's grades come from a coarse elevation model,
   *                                       which the legend then says beside its classes.
   * @param {string} [options.gradeAttribution=''] - The elevation models' credit, as markup. It rides on both
   *                                       sources, so MapLibre's own attribution control shows it and a basemap swap
   *                                       cannot lose it: the control credits only a source some visible layer uses,
   *                                       and the neighborhoods unit hides the streets.
   * @param {Function} [options.onGradeClasses] - Called with an array of slope-class indices when the legend's
   *                                       classes are clicked (empty to clear), so the owner can brush on them.
   */
  constructor(map, { model, streets, regions, onSelect, onHover = () => {}, tooltipHtml, clickClaimed = () => false,
    hoverClaimed = () => false, dark = false, gradeBreaks = null, regionGradeBreaks = null, gradeCoarse = false,
    gradeAttribution = '', onGradeClasses = () => {} }) {
    this.#map = map;
    this.#model = model;
    this.#onSelect = onSelect;
    this.#onHover = onHover;
    this.#tooltipHtml = tooltipHtml;
    this.#clickClaimed = clickClaimed;
    this.#hoverClaimed = hoverClaimed;
    this.#streets = streets;
    this.#regions = regions;
    this.#showUnaudited = model.state.showUnaudited;
    this.#gradeBreaks = gradeBreaks && gradeBreaks.length > 0 ? gradeBreaks : null;
    this.#regionGradeBreaks = regionGradeBreaks && regionGradeBreaks.length > 0 ? regionGradeBreaks : null;
    this.#gradeAttribution = gradeAttribution;
    this.#showGrade = model.state.showGrade;
    this.#unit = model.state.unit;
    this.#applyPalette(dark);
    this.#tooltip = new maplibregl.Popup({
      closeButton: false, closeOnClick: false, focusAfterOpen: false, className: 'acs-tooltip', maxWidth: '280px',
    });
    this.#addHatchImage();
    this.#addRegionLayers(regions);
    this.#addStreetLayers(streets);
    this.#addInteractions();
    // After the navigation control: the corner's reversed flex row keeps the first control at the edge.
    this.#legend = new AccessScoreMapLegend({
      gradeBreaks: this.#gradeBreaks, regionGradeBreaks: this.#regionGradeBreaks, gradeCoarse, onGradeClasses,
      regionGradeLimit: model.config.grade?.walking_surface_limit ?? null,
    });
    this.#map.addControl(this.#legend, 'top-right');
    this.#legend.setDark(dark);
    this.#legend.setGrade(this.#showGrade, model.displayGradeStatistic);
    this.setUnit(this.#unit);
    this.applyScores();
  }

  /** Chooses the chrome palette for a basemap. */
  #applyPalette(dark) {
    this.#dark = dark;
    this.#palette = dark
      ? {
          regionNone: '--color-neutral-800', streetNone: '--color-neutral-700', outline: '--color-neutral-300',
          text: '--color-neutral-100', halo: '--color-neutral-900', casing: '--color-neutral-white',
          hatch: '--color-neutral-500',
        }
      : {
          regionNone: '--color-neutral-200', streetNone: '--color-neutral-400', outline: '--color-neutral-white',
          text: '--color-neutral-900', halo: '--color-neutral-white', casing: '--color-neutral-black',
          hatch: '--color-neutral-600',
        };
  }

  /** The ramp stepping the map surface needs. */
  get #mode() {
    return this.#dark ? 'dark' : 'light';
  }

  /**
   * Switches the palette and the legend to a basemap. Nothing on the map repaints until `remount`, which the page
   * calls once the new style has loaded.
   * @param {boolean} dark - True for the dark basemap.
   */
  setDark(dark) {
    this.#applyPalette(dark);
    this.#legend.setDark(dark);
  }

  /**
   * Rebuilds everything the tool added to the map after a `setStyle`. Feature-state does not survive a style swap,
   * so the dim bookkeeping starts from empty rather than from the last batch.
   */
  remount() {
    for (const id of [AccessScoreMapView.REGION_FILL_LAYER, AccessScoreMapView.REGION_HATCH_LAYER,
      AccessScoreMapView.REGION_OUTLINE_LAYER, AccessScoreMapView.REGION_LABEL_LAYER,
      AccessScoreMapView.STREET_SELECTED_LAYER, AccessScoreMapView.STREET_LAYER]) {
      if (this.#map.getLayer(id)) this.#map.removeLayer(id);
    }
    for (const id of [AccessScoreMapView.REGION_SOURCE, AccessScoreMapView.STREET_SOURCE]) {
      if (this.#map.getSource(id)) this.#map.removeSource(id);
    }
    if (this.#map.hasImage(AccessScoreMapView.HATCH_IMAGE)) this.#map.removeImage(AccessScoreMapView.HATCH_IMAGE);
    this.#hover = { source: null, id: null };
    this.#tooltip.remove();
    for (const source of Object.keys(this.#dimmed)) this.#dimmed[source] = new Set();
    this.#addHatchImage();
    this.#addRegionLayers(this.#regions);
    this.#addStreetLayers(this.#streets);
    this.#applyUnitVisibility();
    this.setSelection(this.#selected.id === null ? null : this.#selected);
    this.#scoresPending = true;
    this.#dimPending = true;
    this.#schedule();
  }

  /**
   * Shows one unit's layers and hides the other's. Streets keep a faint presence under the choropleth so the
   * network stays legible, but only the active unit answers hover and click.
   * @param {string} unit - 'streets' or 'regions'.
   */
  setUnit(unit) {
    this.#unit = unit;
    this.#legend.setUnit(unit);
    this.#applyUnitVisibility();
    this.#repaintRegions();
    this.#clearHover();
    this.#tooltip.remove();
    // A brush is a set of the active unit's ids, so the other unit's dims are stale the moment the unit flips.
    this.#brush = null;
    this.#dimPending = true;
    this.#schedule();
  }

  /** Shows the active unit's layers and hides the other's; region outlines stay on as region context. */
  #applyUnitVisibility() {
    const streets = this.#unit === 'streets';
    this.#map.setLayoutProperty(AccessScoreMapView.STREET_LAYER, 'visibility', streets ? 'visible' : 'none');
    this.#map.setLayoutProperty(AccessScoreMapView.STREET_SELECTED_LAYER, 'visibility', streets ? 'visible' : 'none');
    for (const id of [AccessScoreMapView.REGION_FILL_LAYER, AccessScoreMapView.REGION_HATCH_LAYER,
      AccessScoreMapView.REGION_LABEL_LAYER]) {
      this.#map.setLayoutProperty(id, 'visibility', streets ? 'none' : 'visible');
    }
  }

  /**
   * Writes the model's current scores into feature-state, coalescing calls into one pass per animation frame so a
   * slider drag costs one batch per frame however many `input` events it fires.
   */
  applyScores() {
    this.#scoresPending = true;
    this.#schedule();
    // A reweighting moves the selected feature's score, and the caret with it.
    if (this.#hover.id === null) this.#markSelectionOnLegend();
  }

  /**
   * Dims every feature of the active unit outside a set of ids — the map's side of a chart brush — or clears the
   * dimming. Writes only the difference from the last call, and shares `applyScores`'s animation frame, so a
   * slider drag with a brush in force still costs one batch per frame.
   * @param {?Iterable<number>} ids - The street or region ids to keep bright, or null for no brush.
   */
  setBrush(ids) {
    this.#brush = ids ? new Set(ids) : null;
    this.#dimPending = true;
    this.#schedule();
  }

  /** One animation frame flushes whatever is pending: scores, dims, or both. */
  #schedule() {
    if (this.#frame !== null) return;
    this.#frame = requestAnimationFrame(() => {
      this.#frame = null;
      if (this.#scoresPending) this.#writeScores();
      if (this.#dimPending) this.#writeDims();
      this.#scoresPending = false;
      this.#dimPending = false;
    });
  }

  /** Hides the hover tooltip, e.g. when a selection opens the panel while the pointer sits on the map. */
  hideTooltip() {
    this.#tooltip.remove();
  }

  /**
   * Whether unaudited streets are drawn at all.
   * @param {boolean} show - True to draw them faintly, false to hide them.
   */
  setShowUnaudited(show) {
    this.#showUnaudited = show;
    this.#map.setPaintProperty(AccessScoreMapView.STREET_LAYER, 'line-opacity', this.#streetOpacity());
  }

  /**
   * Colors the map by grade, or by score again. The choice holds for both units, each with classes of its own.
   * @param {boolean} show - True for grade. Ignored (score stays) in a unit the city has no classes for.
   */
  setShowGrade(show) {
    this.#showGrade = show;
    this.#repaintStreets();
    this.#repaintRegions();
    this.#legend.setGrade(this.#showGrade, this.#model.displayGradeStatistic);
    // The box can be ticked from the keyboard with the pointer resting on the map, under a card about the old coloring.
    this.#clearHover();
    this.#tooltip.remove();
  }

  /**
   * Repaints the streets for the slope statistic now in force (#5223). Nothing is re-uploaded: both statistics are
   * already on every feature.
   */
  setGradeStatistic() {
    this.#repaintStreets();
    this.#legend.setGrade(this.#showGrade, this.#model.displayGradeStatistic);
  }

  /**
   * Marks the slope classes a brush is on, so the legend reflects a selection it did not make itself.
   * @param {number[]} classes - Class indices, empty for none.
   */
  setGradeSelection(classes) {
    this.#legend.setSelection(classes);
  }

  /** The three paint properties that depend on which grade, or whether a grade, the streets are colored by. */
  #repaintStreets() {
    this.#map.setPaintProperty(AccessScoreMapView.STREET_LAYER, 'line-color', this.#streetColor());
    this.#map.setPaintProperty(AccessScoreMapView.STREET_LAYER, 'line-width', this.#streetWidth());
    this.#map.setPaintProperty(AccessScoreMapView.STREET_LAYER, 'line-opacity', this.#streetOpacity());
  }

  /** The region paint that depends on the coloring in force: the fill, and which regions are hatched over it. */
  #repaintRegions() {
    this.#map.setPaintProperty(AccessScoreMapView.REGION_FILL_LAYER, 'fill-color', this.#regionColor());
    this.#map.setFilter(AccessScoreMapView.REGION_HATCH_LAYER, this.#hatchFilter());
  }

  /**
   * Marks a feature as selected (a persistent outline) and remembers it for the URL.
   * @param {?{unit: string, id: number}} selection - The selection, or null to clear.
   */
  setSelection(selection) {
    this.#selected = selection ? { ...selection } : { unit: null, id: null };
    const streetId = this.#selected.unit === 'streets' ? this.#selected.id : -1;
    this.#map.setFilter(AccessScoreMapView.STREET_SELECTED_LAYER, ['==', ['get', 'street_edge_id'], streetId]);
    this.#map.setPaintProperty(AccessScoreMapView.REGION_OUTLINE_LAYER, 'line-width', [
      'case',
      ['==', ['get', 'region_id'], this.#selected.unit === 'regions' ? this.#selected.id : -1], 3.5,
      ['boolean', ['feature-state', 'hover'], false], 2.5,
      1.2,
    ]);
    if (this.#hover.id === null) this.#markSelectionOnLegend();
  }

  /**
   * Lights a street as the pointer would, for a hover that starts in the street panel (its "continues as" button,
   * #5748), or puts it out. No tooltip, no legend mark, no report through `onHover`: the pointer is not on the map.
   * @param {?number} streetId - The street, or null to clear.
   */
  hoverStreet(streetId) {
    this.#clearHover();
    if (streetId === null || streetId === undefined) return;
    this.#hover = { source: AccessScoreMapView.STREET_SOURCE, id: streetId, html: null };
    this.#map.setFeatureState({ source: AccessScoreMapView.STREET_SOURCE, id: streetId }, { hover: true });
  }

  /**
   * Shows a neighborhood's hover card without the pointer on the map: for a ranked row under the pointer or keyboard
   * focus (#6152). The card sits at the neighborhood's center, pulled into the part of the map the drawer and the
   * dock leave visible, so a neighborhood half under the dock still gets a card a reader can see.
   * @param {?number} regionId - The neighborhood, or null to take the card down.
   */
  showRegionCard(regionId) {
    this.#tooltip.remove();
    if (regionId === null || regionId === undefined) return;
    const bounds = this.#regionBounds.get(regionId);
    const html = bounds ? this.#tooltipHtml({ unit: 'regions', id: regionId }) : null;
    if (!html) return;
    const [[x0, y0], [x1, y1]] = this.#visibleBox();
    const inset = 8;
    const clamp = (v, lo, hi) => (lo > hi ? (lo + hi) / 2 : Math.min(hi, Math.max(lo, v)));
    const center = this.#map.project(boundsCenter(bounds));
    const at = this.#map.unproject([clamp(center.x, x0 + inset, x1 - inset), clamp(center.y, y0 + inset, y1 - inset)]);
    this.#tooltip.setLngLat(at).setHTML(html).addTo(this.#map);
  }

  /**
   * Flies the map to a region's polygon, framed inside the part of the map the drawer, the dock and the panel leave
   * visible (#6152). The camera is computed against the padding the map is heading for, not the one it has drawn: a
   * selection that just opened the panel starts the padding's ease in the same tick, and a fit against the old
   * padding would leave the region under the panel. The fly then carries that target, so its landing is padded too.
   * @param {number} regionId - The region to frame.
   */
  flyToRegion(regionId) {
    const bounds = this.#regionBounds.get(regionId);
    if (!bounds) return;
    const target = paddingTarget(this.#map);
    const margin = AccessScoreMapView.REGION_FIT_MARGIN;
    const fit = {
      top: target.top + margin, right: target.right + margin,
      bottom: target.bottom + margin, left: target.left + margin,
    };
    const camera = this.#map.cameraForBounds(bounds, { padding: fit, absolutePadding: true, maxZoom: 15 });
    if (!camera) return;
    this.#map.flyTo({ center: camera.center, zoom: camera.zoom, bearing: camera.bearing, padding: target });
  }

  /**
   * A region's bounds, for ranking the regions in view by their distance from the map center.
   * @param {number} regionId - The region.
   * @returns {?import('../common/geoBounds.js').Bounds} Its bounds, or null for an unknown id.
   */
  regionBoundsOf(regionId) {
    return this.#regionBounds.get(regionId) ?? null;
  }

  /**
   * The ids of the regions whose bounding box touches the part of the map the user can see. A bounding-box test
   * rather than `queryRenderedFeatures` on the fill layer, which returns one entry per tile per polygon.
   * @returns {Set<number>} Region ids.
   */
  visibleRegionIds() {
    const [[x0, y0], [x1, y1]] = this.#visibleBox();
    const sw = this.#map.unproject([x0, y1]);
    const ne = this.#map.unproject([x1, y0]);
    const out = new Set();
    for (const [id, b] of this.#regionBounds) {
      if (b[0][0] <= ne.lng && b[1][0] >= sw.lng && b[0][1] <= ne.lat && b[1][1] >= sw.lat) {
        out.add(id);
      }
    }
    return out;
  }

  /**
   * The pixel box of the map not covered by the drawer or the dock: the map's canvas minus its padding, which is
   * exactly what those overlays set.
   * @returns {Array<Array<number>>} `[[left, top], [right, bottom]]` in canvas pixels.
   */
  #visibleBox() {
    const p = this.#map.getPadding();
    const { width, height } = this.#map.getContainer().getBoundingClientRect();
    return [[p.left, p.top], [Math.max(p.left, width - p.right), Math.max(p.top, height - p.bottom)]];
  }

  /** The hatch tile: thin diagonal grey strokes, so an unscored region reads as "no data" rather than a color. */
  #addHatchImage() {
    const size = 12;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    ctx.strokeStyle = AccessScoreMapView.#token(this.#palette.hatch);
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(-2, size + 2);
    ctx.lineTo(size + 2, -2);
    ctx.moveTo(-2, size / 2 + 2);
    ctx.lineTo(size / 2 + 2, -2);
    ctx.moveTo(size / 2 - 2, size + 2);
    ctx.lineTo(size + 2, size / 2 - 2);
    ctx.stroke();
    this.#map.addImage(AccessScoreMapView.HATCH_IMAGE, ctx.getImageData(0, 0, size, size), { pixelRatio: 1 });
  }

  /** Region fill, hatch, outline, and name layers, bottom to top. */
  #addRegionLayers(regions) {
    for (const f of regions.features || []) this.#regionBounds.set(f.properties.region_id, geometryBounds(f.geometry));
    const slim = {
      type: 'FeatureCollection',
      features: (regions.features || []).map((f) => ({
        type: 'Feature',
        geometry: f.geometry,
        properties: {
          region_id: f.properties.region_id,
          name: f.properties.name,
          // Negative for "too little measured", since the step expression cannot take a null.
          grade_share: this.#gradeShareOf(f.properties.region_id) ?? -1,
        },
      })),
    };
    this.#map.addSource(AccessScoreMapView.REGION_SOURCE, {
      type: 'geojson', data: slim, promoteId: 'region_id',
      ...(this.#gradeAttribution ? { attribution: this.#gradeAttribution } : {}),
    });
    const dim = ['boolean', ['feature-state', 'dim'], false];
    this.#map.addLayer({
      id: AccessScoreMapView.REGION_FILL_LAYER,
      type: 'fill',
      source: AccessScoreMapView.REGION_SOURCE,
      paint: {
        'fill-color': this.#regionColor(),
        // A fuller fill on the dark basemap: at 0.7 the ramp muddies against near-black land.
        'fill-opacity': [
          'case', dim, 0.15, ['boolean', ['feature-state', 'hover'], false], 0.95, this.#dark ? 0.85 : 0.7,
        ],
      },
    });
    // A filter can't read feature-state, so the hatch layer is filtered on an id list that a new score or a change of
    // coloring rewrites.
    this.#map.addLayer({
      id: AccessScoreMapView.REGION_HATCH_LAYER,
      type: 'fill',
      source: AccessScoreMapView.REGION_SOURCE,
      filter: this.#hatchFilter(),
      paint: { 'fill-pattern': AccessScoreMapView.HATCH_IMAGE, 'fill-opacity': 0.9 },
    });
    this.#map.addLayer({
      id: AccessScoreMapView.REGION_OUTLINE_LAYER,
      type: 'line',
      source: AccessScoreMapView.REGION_SOURCE,
      paint: {
        'line-color': AccessScoreMapView.#token(this.#palette.outline),
        'line-width': ['case', ['boolean', ['feature-state', 'hover'], false], 2.5, 1.2],
        'line-opacity': 0.9,
      },
    });
    this.#map.addLayer({
      id: AccessScoreMapView.REGION_LABEL_LAYER,
      type: 'symbol',
      source: AccessScoreMapView.REGION_SOURCE,
      minzoom: 12,
      layout: {
        'text-field': ['get', 'name'],
        'text-size': 12,
        'text-font': BasemapStyle.TEXT_FONT,
        'text-allow-overlap': false,
      },
      paint: {
        'text-color': AccessScoreMapView.#token(this.#palette.text),
        'text-halo-color': AccessScoreMapView.#token(this.#palette.halo),
        'text-halo-width': 1.5,
        'text-opacity': ['case', dim, 0.3, 1],
      },
    });
  }

  /** Street lines colored by feature-state score, plus a casing layer for the selected street. */
  #addStreetLayers(streets) {
    // Only what the paint expressions and the popup need travels to the GPU; the counts stay in the model.
    const slim = {
      type: 'FeatureCollection',
      features: streets.features.map((f) => ({
        type: 'Feature',
        geometry: f.geometry,
        properties: {
          street_edge_id: f.properties.street_edge_id,
          region_id: f.properties.region_id,
          audited: f.properties.audit_count > 0 ? 1 : 0,
          // Both statistics travel: the slope coloring follows whichever one the score is using, and with a single
          // baked-in `grade` that switch would rewrite every feature where two properties make it a repaint.
          // Negative for "no grade", since the step expression cannot take a null.
          grade_mean: this.#model.gradeBy(f.properties.street_edge_id, 'mean_grade') ?? -1,
          grade_max: this.#model.gradeBy(f.properties.street_edge_id, 'max_grade') ?? -1,
        },
      })),
    };
    this.#map.addSource(AccessScoreMapView.STREET_SOURCE, {
      type: 'geojson', data: slim, promoteId: 'street_edge_id', tolerance: 0.5,
      ...(this.#gradeAttribution ? { attribution: this.#gradeAttribution } : {}),
    });
    this.#map.addLayer({
      id: AccessScoreMapView.STREET_SELECTED_LAYER,
      type: 'line',
      source: AccessScoreMapView.STREET_SOURCE,
      filter: ['==', ['get', 'street_edge_id'], -1],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': AccessScoreMapView.#token(this.#palette.casing),
        'line-width': ['interpolate', ['linear'], ['zoom'], 10, 5, 14, 9, 17, 16],
        'line-opacity': 0.9,
      },
    });
    this.#map.addLayer({
      id: AccessScoreMapView.STREET_LAYER,
      type: 'line',
      source: AccessScoreMapView.STREET_SOURCE,
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': this.#streetColor(),
        'line-width': this.#streetWidth(),
        'line-opacity': this.#streetOpacity(),
      },
    });
  }

  /** The region color expression: the steep-share classes, or the score ramp over feature-state. */
  #regionColor() {
    const noneColor = AccessScoreMapView.#token(this.#palette.regionNone);
    if (this.showingRegionGrade) {
      return AccessScoreGradeRamp.expression(['get', 'grade_share'], this.#regionGradeBreaks,
        { noneColor, mode: this.#mode });
    }
    return ScoreRamp.expression(['coalesce', ['feature-state', 'score'], -1], { noneColor, mode: this.#mode });
  }

  /** @returns {number[]} The regions the coloring in force has too little behind to color. */
  #hatchIds() {
    const regions = this.#model.regionStats;
    const blank = this.showingRegionGrade
      ? regions.filter((r) => this.#gradeShareOf(r.regionId) === null)
      : regions.filter((r) => r.belowFloor || r.score === null);
    return blank.map((r) => r.regionId);
  }

  /** The hatch layer's filter, over [[#hatchIds]]. */
  #hatchFilter() {
    return ['in', ['get', 'region_id'], ['literal', this.#hatchIds()]];
  }

  /** A region's share of steep street length, or null where too little of it is measured to say. */
  #gradeShareOf(regionId) {
    const r = this.#model.explainRegionGrade(regionId);
    return r?.sufficient ? r.over5Share : null;
  }

  /** Whether the street lines wear the slope classes, whichever unit is on screen. */
  get #streetsByGrade() {
    return this.#showGrade && this.#gradeBreaks !== null;
  }

  /**
   * The streets the current coloring has nothing to say about, drawn thin and faint: unaudited ones under the score,
   * ones with no usable grade under the slope.
   * @returns {Array} A boolean style expression.
   */
  #streetIsBlank() {
    return this.#streetsByGrade ? ['<', this.#gradeExpr(), 0] : ['==', ['get', 'audited'], 0];
  }

  /** Which of the two grade properties the slope coloring reads: whichever statistic the score is using. */
  #gradeExpr() {
    return ['get', this.#model.displayGradeStatistic === 'mean_grade' ? 'grade_mean' : 'grade_max'];
  }

  /** The street color expression: the slope classes, or the score ramp over feature-state. */
  #streetColor() {
    const noneColor = AccessScoreMapView.#token(this.#palette.streetNone);
    if (this.#streetsByGrade) {
      return AccessScoreGradeRamp.expression(this.#gradeExpr(), this.#gradeBreaks, { noneColor, mode: this.#mode });
    }
    return ScoreRamp.expression(['coalesce', ['feature-state', 'score'], -1], { noneColor, mode: this.#mode });
  }

  /** The street width expression: wider on hover, thinner where the coloring has nothing to say. */
  #streetWidth() {
    const hovered = ['boolean', ['feature-state', 'hover'], false];
    const blank = this.#streetIsBlank();
    return [
      'interpolate', ['linear'], ['zoom'],
      10, ['case', hovered, 3, blank, 0.8, 1.2],
      14, ['case', hovered, 6, blank, 1.5, 3],
      17, ['case', hovered, 12, blank, 3, 7],
    ];
  }

  /**
   * The street opacity expression: colored streets full, blank ones faint, and everything outside a brush dimmed —
   * blank streets included, or they would read brighter than the scored streets a brush left out. "Show unaudited
   * streets" hides the blank ones under the score only: under the slope, a street with no grade is the rare bridge
   * or tunnel, and hiding it would punch holes in the network.
   */
  #streetOpacity() {
    const dim = ['boolean', ['feature-state', 'dim'], false];
    const showBlank = this.#streetsByGrade || this.#showUnaudited;
    return [
      'case',
      this.#streetIsBlank(), showBlank ? ['case', dim, 0.1, 0.55] : 0,
      dim, 0.15,
      0.92,
    ];
  }

  /** Hover state + tooltip and click selection for whichever unit is active. */
  #addInteractions() {
    const bind = (layer, source, unit) => {
      this.#map.on('mousemove', layer, (e) => {
        if (this.#unit !== unit || !e.features.length) return;
        // A cluster dot under the pointer owns the tooltip; two popups over one spot is unreadable.
        if (this.#hoverClaimed(e)) {
          this.#clearHover();
          this.#tooltip.remove();
          return;
        }
        const id = e.features[0].id;
        if (this.#hover.id !== id || this.#hover.source !== source) {
          this.#clearHover();
          // The tooltip's HTML is built once per feature, not per pixel: a region's explanation is a pass
          // over every street in it, and the pointer moves a hundred times while resting on one.
          this.#hover = { source, id, html: this.#tooltipHtml({ unit, id }) };
          this.#map.setFeatureState({ source, id }, { hover: true });
          this.#map.getCanvas().style.cursor = 'pointer';
          this.#markOnLegend(unit, id);
          this.#onHover({ unit, id, score: this.#scoreOf(unit, id) });
        }
        if (this.#hover.html) this.#tooltip.setLngLat(e.lngLat).setHTML(this.#hover.html).addTo(this.#map);
      });
      this.#map.on('mouseleave', layer, () => {
        if (this.#unit !== unit) return;
        this.#clearHover();
        this.#tooltip.remove();
        this.#map.getCanvas().style.cursor = '';
      });
      this.#map.on('click', layer, (e) => {
        if (this.#unit !== unit || !e.features.length || this.#clickClaimed(e)) return;
        e.preventDefault();
        this.#onSelect({ unit, id: e.features[0].id, lngLat: e.lngLat });
      });
    };
    bind(AccessScoreMapView.STREET_LAYER, AccessScoreMapView.STREET_SOURCE, 'streets');
    bind(AccessScoreMapView.REGION_FILL_LAYER, AccessScoreMapView.REGION_SOURCE, 'regions');
    // A click on bare map clears the selection. A layer's handler marks its click with defaultPrevented only once
    // it has run, and the cluster and place layers are mounted after this view, so their clicks reach here unmarked.
    // They are asked directly, or a click on a cluster dot would close the street panel under its sheet (#5748).
    this.#map.on('click', (e) => {
      if (e.defaultPrevented || this.#selected.id === null || this.#clickClaimed(e)) return;
      this.#onSelect(null);
    });
    // Leaving the canvas for a DOM element over it — the address-search pin and its popup, a control — fires no
    // layer mouseleave, and the tooltip would otherwise sit open beside the pin's own popup.
    this.#map.on('mouseout', () => {
      this.#clearHover();
      this.#tooltip.remove();
      this.#map.getCanvas().style.cursor = '';
    });
  }

  /** A street's or region's score under the current weights, or null where it has none. */
  #scoreOf(unit, id) {
    if (unit === 'streets') {
      const s = this.#model.explainStreet(id);
      return s && s.audited ? s.score : null;
    }
    const r = this.#model.explainRegion(id);
    return r && !r.belowFloor ? r.score : null;
  }

  #clearHover() {
    if (this.#hover.id !== null) {
      this.#map.setFeatureState({ source: this.#hover.source, id: this.#hover.id }, { hover: false });
      this.#onHover(null);
    }
    this.#hover = { source: null, id: null };
    this.#markSelectionOnLegend();
  }

  /** With nothing hovered, the legend marks the selection (or nothing). */
  #markSelectionOnLegend() {
    const { unit, id } = this.#selected;
    this.#markOnLegend(unit, unit === this.#unit ? id : null);
  }

  /**
   * Points the legend at a feature: the caret at its score, and a region's class row while regions wear the classes.
   * @param {?string} unit - The feature's unit.
   * @param {?number} id - The feature, or null to mark nothing.
   */
  #markOnLegend(unit, id) {
    this.#legend.mark(id === null ? null : this.#scoreOf(unit, id));
    if (id !== null && this.showingRegionGrade) this.#legend.markGrade(this.#gradeShareOf(id));
    else this.#legend.clearGradeMark();
  }

  /** Whether the streets are what is on screen, colored by slope. */
  get showingGrade() {
    return this.#streetsByGrade && this.#unit === 'streets';
  }

  /** Whether the regions are what is on screen, colored by their share of steep street length (#6151). */
  get showingRegionGrade() {
    return this.#showGrade && this.#unit === 'regions' && this.#regionGradeBreaks !== null;
  }

  /**
   * The dim batch: the active unit's features outside the brush get `dim: true`, everything else `dim: false` —
   * written as the difference from the last batch. The inactive unit's dims are always cleared, so a brush set in
   * one unit never lingers under the other.
   */
  #writeDims() {
    const streets = this.#unit === 'streets';
    const activeSource = streets ? AccessScoreMapView.STREET_SOURCE : AccessScoreMapView.REGION_SOURCE;
    for (const source of Object.keys(this.#dimmed)) {
      const target = new Set();
      if (this.#brush && source === activeSource) {
        if (streets) {
          for (const id of this.#model.streetIds) if (!this.#brush.has(id)) target.add(id);
        } else {
          for (const r of this.#model.regionStats) if (!this.#brush.has(r.regionId)) target.add(r.regionId);
        }
      }
      const current = this.#dimmed[source];
      for (const id of current) if (!target.has(id)) this.#map.setFeatureState({ source, id }, { dim: false });
      for (const id of target) if (!current.has(id)) this.#map.setFeatureState({ source, id }, { dim: true });
      this.#dimmed[source] = target;
    }
  }

  /** The feature-state batch: every street's score, every region's score and floor flag. */
  #writeScores() {
    const ids = this.#model.streetIds;
    const scores = this.#model.streetScores;
    const audited = this.#model.streetAudited;
    const source = AccessScoreMapView.STREET_SOURCE;
    for (let i = 0; i < ids.length; i++) {
      if (audited[i] === 1) this.#map.setFeatureState({ source, id: ids[i] }, { score: scores[i] });
    }
    for (const r of this.#model.regionStats) {
      this.#map.setFeatureState({ source: AccessScoreMapView.REGION_SOURCE, id: r.regionId }, {
        score: r.score === null || r.belowFloor ? -1 : r.score,
        belowFloor: r.belowFloor || r.score === null,
      });
    }
    // fill-pattern can't read feature-state through a paint expression, so the hatch layer filters on it instead.
    this.#map.setFilter(AccessScoreMapView.REGION_HATCH_LAYER, this.#hatchFilter());
  }

  /** A main.css color token's value. */
  static #token(name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  }
}
