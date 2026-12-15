/**
 * The neighborhoods on the Label Map (#6150), in both of its views.
 *
 * In the Labels view they are outlines under the labels: hovering an empty part of one names it and says how far
 * along it is, and a click there opens its card. In the Progress view they are the subject: each is shaded by the
 * percent of its streets explored, carries its name and that percent as a label (`regionLabels.js`), and is listed
 * in the sidebar. The fill and outline layers are `addRegionsToMap`'s; this class restyles them per view and adds a
 * white casing and the labels. The basemap's own neighborhood names are hidden while ours are showing.
 *
 * The Progress view's shading is for comparing neighborhoods across the city. Zooming in hands the map over to the
 * streets (`HANDOFF_ZOOM`): the fill thins to a faint tint and the percents fade out, the outlines stay, and the
 * streets say what is left in the Streets rows' own colors on a ground light enough to read them against.
 *
 * Labels and streets are drawn above the neighborhoods and own the pointer wherever they are: the host's `claims`
 * says when one is under it, and the neighborhood then neither highlights nor opens. That is what keeps the tooltip
 * from getting in the way of reading labels, the complaint that retired the old one (#4391).
 */

import * as turf from '@turf/turf';
import maplibregl from '../common/maplibregl.js';
import { geometryBounds } from '../common/geoBounds.js';
import { BasemapStyle } from './BasemapStyle.js';
import { HANDOFF_ZOOM, percentOf } from './regionProgress.js';
import {
  MARKED_LAYER, NAME_LAYER, PERCENT_LAYER, basemapNameLayers, labelAnchor, labelLayers, labelPoint, markedFilter,
} from './regionLabels.js';
import '../../css/components/ps-region-progress.css';

export class RegionProgressLayer {
  static SOURCE = 'region-polygons';
  static FILL_LAYER = 'region-polygons';
  static OUTLINE_LAYER = 'region-polygons-outline';
  static CASING_LAYER = 'region-polygons-casing';
  static LABEL_SOURCE = 'region-progress-labels';
  static LABEL_LAYER = PERCENT_LAYER;
  /** Bottom to top, the order `raise` must keep: a higher layer's labels are placed first. */
  static LABEL_LAYERS = [PERCENT_LAYER, NAME_LAYER, MARKED_LAYER];

  /** How long the pointer rests on a neighborhood before its tooltip shows, so a pass across the map shows none. */
  static TOOLTIP_DELAY_MS = 250;
  /** The widest the tooltip gets before a long neighborhood name wraps; also the room it needs to the right. */
  static TOOLTIP_MAX_WIDTH_PX = 260;
  /** The room a two-line tooltip needs below the pointer. */
  static TOOLTIP_ROOM_BELOW_PX = 48;
  /** How far the tooltip's near corner stands off the pointer, for each corner it can hang from. */
  static #TOOLTIP_OFFSETS = /** @type {Record<string, [number, number]>} */ ({
    'top-left': [12, 16], 'top-right': [-12, 16], 'bottom-left': [12, -12], 'bottom-right': [-12, -12],
  });

  /** How solid the shading is across the city, where it is the picture. */
  static FILL_OPACITY_FAR = 0.8;
  /** How solid it is once the streets have taken over: a tint that still says which neighborhood is which. */
  static FILL_OPACITY_NEAR = 0.14;
  /** The shading by zoom: one smooth fade across the handoff, the legend's hue at both ends. */
  static FILL_OPACITY = ['interpolate', ['linear'], ['zoom'],
    HANDOFF_ZOOM.from, RegionProgressLayer.FILL_OPACITY_FAR, HANDOFF_ZOOM.to, RegionProgressLayer.FILL_OPACITY_NEAR];

  /**
   * The percents fade out over the second half of the handoff: they stay while the shading still reads, and are
   * gone by the zoom the legend says the streets have taken over, so they never sit on top of street lines.
   */
  static LABEL_OPACITY = ['interpolate', ['linear'], ['zoom'],
    (HANDOFF_ZOOM.from + HANDOFF_ZOOM.to) / 2, 1, HANDOFF_ZOOM.to, 0];

  /** The closest a list selection zooms in: a small neighborhood is shown with some of its surroundings. */
  static FRAME_MAX_ZOOM = 15.5;

  /** The feature property the shading reads for each measure, as `/regions/completionRates` names them. */
  static #PERCENT_PROPERTY = Object.freeze({ explored: 'explored_percent', current: 'current_imagery_percent' });

  #map;
  #regions;
  #percentText;
  #view = 'labels';
  /** @type {import('./regionProgress.js').RegionMeasure} */
  #measure;
  #claims;
  #onHover;
  #onSelect;
  #tooltipText;
  #colors;
  /** The fill and outline paint `addRegionsToMap` set, which the Labels view returns to. */
  #labelsPaint;
  /** @type {?number} */
  #hovered = null;
  /** @type {?number} */
  #selected = null;
  /** @type {Map<number, [number, number]>} Where each neighborhood's label sits, and its card absent a click. */
  #anchors = new Map();
  /** @type {Map<string, string>} The basemap name layers hidden for the Progress view, and what to restore. */
  #basemapNames = new Map();
  /** The tooltip in use: one of `#tooltips`, by where on the map the pointer is. */
  #tooltip;
  /** @type {Map<string, maplibregl.Popup>} A tooltip per corner it can hang from; a popup's anchor is fixed for
   *  life. */
  #tooltips = new Map();
  /** Whether the device's pointer can hover at all. A touch screen's taps arrive as a mousemove with no mouseout. */
  #hovers;
  #tooltipTimer = null;
  #tooltipShown = false;
  /** The newest pointer event waiting for the next frame; a fast mouse fires several per frame. */
  #pendingMove = null;
  #moveQueued = false;

  /**
   * @param {maplibregl.Map} map - The map, with `addRegionsToMap`'s source and layers already on it.
   * @param {object} options
   * @param {GeoJSON.FeatureCollection} options.regions - The neighborhoods, completion numbers merged on.
   * @param {(percent: number) => string} options.percentText - A whole percent as the reader's language writes one,
   *     so the map's labels match the list, the card and the tooltip to the character.
   * @param {(e: maplibregl.MapMouseEvent) => boolean} [options.claims] - True when something drawn above the
   *     neighborhoods (a label, a street) is under the pointer and owns the hover and the click.
   * @param {(regionId: ?number) => void} [options.onHover] - Called when the hovered neighborhood changes.
   * @param {(regionId: ?number, at: ?maplibregl.LngLat, cause: 'region'|'claimed'|'map') => void} options.onSelect
   *     - Called on a click: with the neighborhood and where it was clicked, or with null when the click belonged to
   *     something above ('claimed') or landed outside every neighborhood ('map').
   * @param {(regionId: number) => string} options.tooltipText - The hover tooltip's one line for a neighborhood.
   * @param {import('./regionProgress.js').RegionMeasure} [options.measure='explored'] - Which streets the
   *     shading and the labels count.
   */
  constructor(map, {
    regions, percentText, claims = () => false, onHover = () => {}, onSelect, tooltipText, measure = 'explored',
  }) {
    this.#map = map;
    this.#measure = measure;
    this.#regions = new Map(regions.features.map((feature) => [feature.properties.region_id, feature]));
    this.#percentText = percentText;
    this.#claims = claims;
    this.#onHover = onHover;
    this.#onSelect = onSelect;
    this.#tooltipText = tooltipText;
    this.#colors = RegionProgressLayer.#readColors();
    this.#labelsPaint = {
      'fill-color': map.getPaintProperty(RegionProgressLayer.FILL_LAYER, 'fill-color'),
      'fill-opacity': map.getPaintProperty(RegionProgressLayer.FILL_LAYER, 'fill-opacity'),
      'fill-outline-color': map.getPaintProperty(RegionProgressLayer.FILL_LAYER, 'fill-outline-color'),
    };
    this.#hovers = !window.matchMedia('(hover: none)').matches;
    this.#tooltip = this.#tooltipHungFrom('top-left');
    this.#addLayers();
    this.#applyView();
    this.#bind();
  }

  /**
   * Switches what the shading and the labels count: every explored street, or only those on current imagery.
   * @param {import('./regionProgress.js').RegionMeasure} measure - The measure now in force.
   */
  setMeasure(measure) {
    if (measure === this.#measure) return;
    this.#measure = measure;
    /** @type {maplibregl.GeoJSONSource} */ (this.#map.getSource(RegionProgressLayer.LABEL_SOURCE))
      .setData(this.#labelPoints());
    this.#applyView();
  }

  /**
   * Switches between the two views' drawing of the neighborhoods.
   * @param {'labels'|'progress'} view - The view now showing.
   */
  setView(view) {
    if (view === this.#view) return;
    this.#view = view;
    this.#applyView();
  }

  /**
   * Outlines a neighborhood as hovered without a tooltip: the sidebar list's way of pointing at the map.
   * @param {?number} regionId - The neighborhood, or null for none.
   */
  setHovered(regionId) {
    if (regionId === this.#hovered) return;
    this.#setState(this.#hovered, { hover: false });
    this.#hovered = regionId;
    this.#setState(regionId, { hover: true });
    this.#markLabels();
  }

  /**
   * Marks a neighborhood as the one whose card is open.
   * @param {?number} regionId - The neighborhood, or null for none.
   */
  setSelected(regionId) {
    if (regionId === this.#selected) return;
    this.#setState(this.#selected, { selected: false });
    this.#selected = regionId;
    this.#setState(regionId, { selected: true });
    this.#markLabels();
    if (regionId !== null) this.#hideTooltip();
  }

  /**
   * @param {number} regionId - A neighborhood.
   * @returns {?[number, number]} A point inside it, as [lng, lat]: where its label is drawn.
   */
  anchorOf(regionId) {
    return this.#anchors.get(regionId) ?? null;
  }

  /**
   * Brings a neighborhood into view, for a selection made from the list. The map's own padding already keeps it
   * clear of the sidebar.
   * @param {number} regionId - The neighborhood to frame.
   * @param {object} [options]
   * @param {boolean} [options.animate=true] - Fly there; false jumps, for keyboard use and reduced motion.
   * @returns {boolean} Whether the map was sent anywhere: false for a neighborhood that is unknown or has no shape.
   */
  frame(regionId, { animate = true } = {}) {
    const feature = this.#regions.get(regionId);
    if (!feature?.geometry) return false;
    this.#map.fitBounds(geometryBounds(feature.geometry), {
      padding: 56, maxZoom: RegionProgressLayer.FRAME_MAX_ZOOM, animate,
    });
    return true;
  }

  /** Puts the labels back above layers added since: the streets and labels arrive after this is built. */
  raise() {
    for (const id of RegionProgressLayer.LABEL_LAYERS) this.#map.moveLayer(id);
  }

  /** Hands the hovered and the selected neighborhood to the layer that draws a label in full. */
  #markLabels() {
    const marked = [...new Set([this.#hovered, this.#selected])].filter((regionId) => regionId !== null);
    this.#map.setFilter(MARKED_LAYER, markedFilter(marked));
  }

  /** The tokens the layers are painted from, read once: a palette change is then an edit to main.css alone. */
  static #readColors() {
    const style = getComputedStyle(document.documentElement);
    const token = (name) => style.getPropertyValue(name).trim();
    return {
      low: token('--color-progress-ramp-low'),
      high: token('--color-progress-ramp-high'),
      none: token('--color-neutral-200'),
      line: token('--color-pine-800'),
      quiet: token('--color-neutral-600'),
      name: token('--color-neutral-800'),
      strong: token('--color-asphalt-500'),
      casing: token('--color-neutral-white'),
    };
  }

  /**
   * Adds the casing under the outline and the labels on their own point source: a symbol layer on the polygons
   * would repeat a label in every tile its neighborhood crosses.
   */
  #addLayers() {
    const selected = ['boolean', ['feature-state', 'selected'], false];
    this.#map.addLayer({
      id: RegionProgressLayer.CASING_LAYER,
      type: 'line',
      source: RegionProgressLayer.SOURCE,
      layout: { 'line-join': 'round', 'visibility': 'none' },
      paint: { 'line-color': this.#colors.casing, 'line-width': ['case', selected, 7, 3] },
    }, RegionProgressLayer.OUTLINE_LAYER);

    for (const feature of this.#regions.values()) {
      if (!feature.geometry) continue;
      const props = /** @type {import('./regionProgress.js').RegionProgressProps} */ (feature.properties);
      this.#anchors.set(props.region_id, labelAnchor(props) ?? RegionProgressLayer.#anchorFor(feature));
    }
    this.#map.addSource(RegionProgressLayer.LABEL_SOURCE, { type: 'geojson', data: this.#labelPoints() });
    const layers = labelLayers({
      source: RegionProgressLayer.LABEL_SOURCE,
      colors: { strong: this.#colors.strong, quiet: this.#colors.name, halo: this.#colors.casing },
      opacity: RegionProgressLayer.LABEL_OPACITY,
      // Gone, not just transparent, once faded out: a symbol at opacity 0 still claims its place in the map's
      // collision index, and would hide the street and place names under it at the zooms where they matter most.
      maxzoom: HANDOFF_ZOOM.to,
      fonts: { regular: BasemapStyle.TEXT_FONT, medium: BasemapStyle.TEXT_FONT_MEDIUM },
    });
    for (const layer of layers) this.#map.addLayer(layer);
  }

  /**
   * @returns {GeoJSON.FeatureCollection<GeoJSON.Point>} A label point per neighborhood with a shape, carrying its
   *     percent by the measure in force.
   */
  #labelPoints() {
    const features = [...this.#anchors].map(([regionId, anchor]) => {
      const props = /** @type {import('./regionProgress.js').RegionProgressProps} */ (
        this.#regions.get(regionId).properties);
      const percent = percentOf(props, this.#measure);
      return labelPoint(props, anchor, percent, this.#percentText(percent));
    });
    return { type: 'FeatureCollection', features };
  }

  /**
   * A point inside a neighborhood to hang its label on when the feed sent none: its center of mass where that falls
   * inside it, and otherwise (a crescent, two islands) a point guaranteed to be on it.
   * @param {GeoJSON.Feature} feature - A neighborhood.
   * @returns {[number, number]} [lng, lat].
   */
  static #anchorFor(feature) {
    const center = turf.centerOfMass(feature);
    const inside = turf.booleanPointInPolygon(center, /** @type {any} */ (feature));
    return /** @type {[number, number]} */ ((inside ? center : turf.pointOnFeature(feature)).geometry.coordinates);
  }

  /**
   * Hides the basemap's neighborhood and place names while the Progress view shows ours, and puts them back as
   * they were for the Labels view.
   * @param {boolean} hide - Whether the Progress view is showing.
   */
  #hideBasemapNames(hide) {
    const map = this.#map;
    if (hide) {
      for (const id of basemapNameLayers(map.getStyle()?.layers ?? [])) {
        // Already hidden by this view: what to put back is what the layer had before, not the 'none' it has now.
        if (this.#basemapNames.has(id)) continue;
        this.#basemapNames.set(id, map.getLayoutProperty(id, 'visibility') ?? 'visible');
        map.setLayoutProperty(id, 'visibility', 'none');
      }
    } else {
      for (const [id, visibility] of this.#basemapNames) map.setLayoutProperty(id, 'visibility', visibility);
      this.#basemapNames.clear();
    }
  }

  /** Paints the neighborhoods for the current view. */
  #applyView() {
    const map = this.#map;
    const progress = this.#view === 'progress';
    const { FILL_LAYER, OUTLINE_LAYER, CASING_LAYER, LABEL_LAYERS } = RegionProgressLayer;
    const hover = ['boolean', ['feature-state', 'hover'], false];
    const selected = ['boolean', ['feature-state', 'selected'], false];
    const marked = ['any', hover, selected];

    if (progress) {
      // A continuous ramp, not bins: there is then no threshold to declare, and none for the legend to explain.
      // Beneath the basemap's roads, so the street grid and place names stay legible.
      map.setPaintProperty(FILL_LAYER, 'fill-color', ['case',
        ['<=', ['get', 'total_distance_m'], 0], this.#colors.none,
        ['interpolate', ['linear'], ['get', RegionProgressLayer.#PERCENT_PROPERTY[this.#measure]],
          0, this.#colors.low, 100, this.#colors.high]]);
      map.setPaintProperty(FILL_LAYER, 'fill-opacity', RegionProgressLayer.FILL_OPACITY);
      map.setPaintProperty(FILL_LAYER, 'fill-outline-color', 'rgba(0, 0, 0, 0)');
      const below = this.#firstRoadLayer();
      if (below) map.moveLayer(FILL_LAYER, below);
      this.raise();
    } else {
      for (const [property, value] of Object.entries(this.#labelsPaint)) {
        map.setPaintProperty(FILL_LAYER, property, value);
      }
      map.moveLayer(FILL_LAYER, CASING_LAYER);
    }
    // A boundary has to read between two dark neighborhoods and around a light one, hence the white casing under a
    // dark line in the Progress view. Under the labels it stays the faint guide it was until pointed at.
    map.setPaintProperty(OUTLINE_LAYER, 'line-color',
      ['case', marked, this.#colors.strong, progress ? this.#colors.line : this.#colors.quiet]);
    map.setPaintProperty(OUTLINE_LAYER, 'line-width',
      ['case', selected, 3, hover, progress ? 2 : 2.5, progress ? 1 : 1.5]);
    map.setPaintProperty(OUTLINE_LAYER, 'line-opacity', progress ? 1 : ['case', marked, 1, 0.25]);
    map.setLayoutProperty(CASING_LAYER, 'visibility', progress ? 'visible' : 'none');
    for (const id of LABEL_LAYERS) map.setLayoutProperty(id, 'visibility', progress ? 'visible' : 'none');
    this.#hideBasemapNames(progress);
    this.#hideTooltip();
  }

  /**
   * @returns {?string} The id of the basemap's first road layer, or of its first symbol layer in a style with no
   *     roads; null when the style has neither, and the fill then stays where it is.
   */
  #firstRoadLayer() {
    const layers = this.#map.getStyle()?.layers ?? [];
    const road = layers.find((layer) => layer['source-layer'] === 'roads' && layer.type === 'line');
    const ours = RegionProgressLayer.LABEL_LAYERS;
    const symbol = layers.find((layer) => layer.type === 'symbol' && !ours.includes(layer.id));
    return (road ?? symbol)?.id ?? null;
  }

  /**
   * The tooltip that hangs from a given corner, made on first use. Pointer-transparent (ps-region-progress.css) and
   * off to one side of the pointer: it must never catch a click meant for the map, nor cover what the pointer is on.
   * @param {'top-left'|'top-right'|'bottom-left'|'bottom-right'} corner - The tooltip's corner nearest the pointer.
   * @returns {maplibregl.Popup}
   */
  #tooltipHungFrom(corner) {
    if (!this.#tooltips.has(corner)) {
      this.#tooltips.set(corner, new maplibregl.Popup({
        closeButton: false,
        closeOnClick: false,
        focusAfterOpen: false,
        className: 'ps-region-tooltip',
        anchor: corner,
        offset: RegionProgressLayer.#TOOLTIP_OFFSETS[corner],
        maxWidth: `${RegionProgressLayer.TOOLTIP_MAX_WIDTH_PX}px`,
      }));
    }
    return this.#tooltips.get(corner);
  }

  /**
   * Hangs the tooltip below and right of the pointer, turning it to the other side near the map's right or bottom
   * edge, where it would otherwise be cut off. Carries an open tooltip over to the new corner.
   * @param {maplibregl.MapMouseEvent} e - The pointer's latest move.
   */
  #aimTooltip({ point, lngLat }) {
    const { clientWidth, clientHeight } = this.#map.getContainer();
    const [dx, dy] = RegionProgressLayer.#TOOLTIP_OFFSETS['top-left'];
    const right = point.x + dx + RegionProgressLayer.TOOLTIP_MAX_WIDTH_PX > clientWidth;
    const bottom = point.y + dy + RegionProgressLayer.TOOLTIP_ROOM_BELOW_PX > clientHeight;
    const corner = /** @type {'top-left'} */ (`${bottom ? 'bottom' : 'top'}-${right ? 'right' : 'left'}`);
    const next = this.#tooltipHungFrom(corner);
    if (next === this.#tooltip) return;
    const carry = this.#tooltipShown;
    this.#hideTooltip({ keepTimer: true });
    this.#tooltip = next.setLngLat(lngLat);
    if (carry) this.#showTooltip();
  }

  /** Binds the pointer: one handler each for move, leave and click, so the claim is asked once per event. */
  #bind() {
    this.#map.on('mousemove', (e) => {
      // A finger does not hover: its tap arrives as one mousemove and no mouseout, which would leave the tapped
      // neighborhood lit for good. A drag or a flight moves the map under a pointer that is not pointing at it.
      if (!this.#hovers || this.#map.isMoving()) return;
      this.#pendingMove = e;
      if (this.#moveQueued) return;
      this.#moveQueued = true;
      requestAnimationFrame(() => {
        this.#moveQueued = false;
        if (this.#pendingMove) this.#onPointerMove(this.#pendingMove);
      });
    });
    // Leaving the canvas for something over it (the sidebar, a control, a popup) fires no further mousemove, and a
    // move still waiting for its frame must not bring the hover back once the pointer has gone.
    this.#map.on('mouseout', () => {
      this.#pendingMove = null;
      this.#clearPointer();
    });
    // A drag or zoom moves the map under a tooltip anchored to where the pointer was.
    this.#map.on('movestart', () => this.#hideTooltip());
    this.#map.on('click', (e) => {
      if (this.#claims(e)) {
        this.#onSelect(null, null, 'claimed');
        return;
      }
      const regionId = this.#regionAt(e.point);
      if (regionId === null) this.#onSelect(null, null, 'map');
      else this.#onSelect(regionId, e.lngLat, 'region');
    });
  }

  /**
   * @param {maplibregl.Point} point - A point on the canvas.
   * @returns {?number} The neighborhood drawn there, or null.
   */
  #regionAt(point) {
    const hit = this.#map.queryRenderedFeatures(point, { layers: [RegionProgressLayer.FILL_LAYER] })[0];
    return hit ? Number(hit.properties.region_id) : null;
  }

  /**
   * Follows the pointer: highlights the neighborhood under it and starts or moves its tooltip, unless a label or
   * street is there, which then keeps the pointer to itself.
   * @param {maplibregl.MapMouseEvent} e - The latest mousemove.
   */
  #onPointerMove(e) {
    const claimed = this.#claims(e);
    const regionId = claimed ? null : this.#regionAt(e.point);
    if (regionId === null) {
      // Over a label or street the cursor is theirs; over bare map it goes back to the map's own.
      this.#clearPointer({ keepCursor: claimed });
      return;
    }
    // Set on every pass: the label and street layers blank the cursor as the pointer leaves one of theirs, which
    // is often onto a neighborhood.
    this.#map.getCanvas().style.cursor = 'pointer';
    this.#aimTooltip(e);
    this.#tooltip.setLngLat(e.lngLat);
    if (regionId === this.#hovered) return;
    this.setHovered(regionId);
    this.#onHover(regionId);
    // Already showing: carry on to the next neighborhood without the wait, as a menu bar does. Its words change
    // here and only here, not on every frame the pointer spends inside one neighborhood.
    if (this.#tooltipShown) {
      this.#showTooltip();
    } else {
      clearTimeout(this.#tooltipTimer);
      this.#tooltipTimer = setTimeout(() => this.#showTooltip(), RegionProgressLayer.TOOLTIP_DELAY_MS);
    }
  }

  /**
   * Drops the hover and its tooltip.
   * @param {object} [options]
   * @param {boolean} [options.keepCursor=false] - Leave the cursor alone: a label or street under the pointer has
   *     set its own.
   */
  #clearPointer({ keepCursor = false } = {}) {
    if (this.#hovered !== null) {
      this.setHovered(null);
      this.#onHover(null);
      if (!keepCursor) this.#map.getCanvas().style.cursor = '';
    }
    this.#hideTooltip();
  }

  /** Shows the hovered neighborhood's tooltip, except over the one whose card is already open. */
  #showTooltip() {
    if (this.#hovered === null || this.#hovered === this.#selected) {
      this.#hideTooltip();
      return;
    }
    this.#tooltip.setText(this.#tooltipText(this.#hovered));
    if (!this.#tooltipShown) this.#tooltip.addTo(this.#map);
    this.#tooltipShown = true;
  }

  /**
   * Takes the tooltip down.
   * @param {object} [options]
   * @param {boolean} [options.keepTimer=false] - Leave a tooltip that is still waiting to appear waiting: only the
   *     corner it will hang from is changing.
   */
  #hideTooltip({ keepTimer = false } = {}) {
    if (!keepTimer) {
      clearTimeout(this.#tooltipTimer);
      this.#tooltipTimer = null;
    }
    if (this.#tooltipShown) this.#tooltip.remove();
    this.#tooltipShown = false;
  }

  /**
   * @param {?number} regionId - A neighborhood, or null for a no-op.
   * @param {object} state - The feature state to merge.
   */
  #setState(regionId, state) {
    if (regionId === null) return;
    this.#map.setFeatureState({ source: RegionProgressLayer.SOURCE, id: regionId }, state);
  }
}
