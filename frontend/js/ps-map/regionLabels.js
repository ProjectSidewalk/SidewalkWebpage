/**
 * The Progress view's map labels (#6150): a neighborhood's name over its percent. Pure: builds GeoJSON and MapLibre
 * layer specifications.
 *
 * A label hangs on the backend's `label_point`, the point inside the neighborhood furthest from its boundary, so it
 * cannot read as the neighbor's. Under the named label there is always a bare percent at the same point. MapLibre
 * places a higher layer's symbols first, so the percent shows exactly where the named label found no room: that is
 * how a crowded map falls back to percents alone.
 */

/** @typedef {import('./regionProgress.js').RegionProgressProps} RegionProgressProps */

export const PERCENT_LAYER = 'region-progress-percent';
export const NAME_LAYER = 'region-progress-name';
/** The label of the neighborhood being pointed at or selected, drawn in full whatever is around it. */
export const MARKED_LAYER = 'region-progress-marked';

/** A name's size as a share of its percent's. */
const NAME_SCALE = 0.8;
/** Where a name's line wraps, in ems of the name's own size: wide enough to set a four-word name on two lines. */
export const NAME_MAX_EMS = 10;
/** A name that needs more lines than this stays off the map; the tooltip and the card have it in full. */
export const NAME_MAX_LINES = 2;

/** Characters drawn a full em wide. */
const WIDE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/**
 * @param {RegionProgressProps} props - A region's properties.
 * @returns {?[number, number]} The backend's label point as [lng, lat], or null without a valid one.
 */
export function labelAnchor(props) {
  const point = props.label_point;
  if (!Array.isArray(point) || point.length !== 2) return null;
  // Numbers as they are, never coerced: `Number(null)` is 0, and [0, 0] is a place on Earth.
  const [lng, lat] = point;
  const onEarth = Number.isFinite(lng) && Number.isFinite(lat) && Math.abs(lng) <= 180 && Math.abs(lat) <= 90;
  return onEarth ? [lng, lat] : null;
}

/**
 * An estimate of the lines a name wraps to, since Mapbox has no line limit to ask for. It mirrors how Mapbox
 * decides: the text's whole width over the wrap width, rounded up. A Latin letter is taken as 0.55 em, a CJK
 * character as one.
 * @param {string} name - A neighborhood's name.
 * @returns {number} Lines, at least one.
 */
export function nameLines(name) {
  const ems = [...name.trim()].reduce((sum, ch) => sum + (WIDE.test(ch) ? 1 : 0.55), 0);
  return Math.max(1, Math.ceil(ems / NAME_MAX_EMS));
}

/**
 * @param {RegionProgressProps} props - The neighborhood's properties.
 * @param {[number, number]} anchor - Where its label sits, as [lng, lat].
 * @param {number} percent - The whole percent the label shows, by whichever measure the map is counting.
 * @param {string} percentText - That percent as the reader's language writes one ("64 %"): a style expression
 *     could only produce a bare "64%".
 * @returns {GeoJSON.Feature<GeoJSON.Point>} The label point; `name_fits` says whether the name goes on the map.
 */
export function labelPoint(props, anchor, percent, percentText) {
  return {
    type: 'Feature',
    geometry: { type: 'Point', coordinates: anchor },
    properties: {
      region_id: props.region_id,
      name: props.name,
      percent,
      total_distance_m: props.total_distance_m,
      label_percent: percentText,
      name_fits: Boolean(props.name) && nameLines(String(props.name)) <= NAME_MAX_LINES,
    },
  };
}

/**
 * The basemap layers hidden in the Progress view: its neighborhoods are not this city's regions, and their names
 * (and the points of interest') sit among ours as if they were.
 * @param {{id: string, type: string, 'source-layer'?: string}[]} styleLayers - The style's layers.
 * @returns {string[]} Their ids.
 */
export function basemapNameLayers(styleLayers) {
  return styleLayers
    .filter((layer) => layer.type === 'symbol' && (
      (layer['source-layer'] === 'places' && layer.id.includes('subplace'))
      || layer['source-layer'] === 'pois'))
    .map((layer) => layer.id);
}

/**
 * @param {number[]} regionIds - The neighborhoods being pointed at or selected.
 * @returns {any[]} The filter that makes `MARKED_LAYER` draw their labels and no others.
 */
export function markedFilter(regionIds) {
  return ['all', ['>', ['get', 'total_distance_m'], 0], ['in', ['get', 'region_id'], ['literal', regionIds]]];
}

/**
 * @param {object} options
 * @param {string} options.source - The id of the label points' source.
 * @param {{strong: string, quiet: string, halo: string}} options.colors - Text, quieter text, and the halo.
 * @param {any} options.opacity - The labels' opacity, an expression on zoom: they fade out with the shading.
 * @param {number} options.maxzoom - The zoom from which no label is drawn at all.
 * @param {{regular: string[], medium: string[]}} options.fonts - The `text-font` stacks, ones the basemap's glyph
 *     server has: the percent and the marked label in Medium, a name over its percent in Regular and quieter.
 * @returns {object[]} Layer specifications, bottom to top: percents, names, the marked label. None visible yet,
 *     and `MARKED_LAYER` matches nothing until `markedFilter` says which neighborhoods it draws.
 */
export function labelLayers({ source, colors, opacity, maxzoom, fonts }) {
  // A neighborhood without streets has no percent to show.
  const hasStreets = ['>', ['get', 'total_distance_m'], 0];
  const paint = {
    'text-color': colors.strong,
    'text-halo-color': colors.halo,
    // Wide enough to carry a number across the basemap's white street grid on any shade of the ramp.
    'text-halo-width': 2.25,
    'text-halo-blur': 0.5,
    'text-opacity': opacity,
  };
  const base = { type: 'symbol', source, maxzoom };
  const layout = {
    'visibility': 'none',
    // Where two labels collide the neighborhood further from done keeps its own: it is the one being looked for.
    'symbol-sort-key': ['get', 'percent'],
    'text-font': fonts.medium,
    'text-size': ['interpolate', ['linear'], ['zoom'], 10, 14, 14, 19],
  };

  /**
   * The name over the percent, hung by its last line: the percent then sits where the bare one would, and does not
   * jump when the name comes or goes.
   * @param {object} nameStyle - The name's section of the text: its font, and a color where it is to be quieter.
   * @returns {Record<string, any>} Layout properties.
   */
  const stacked = (nameStyle) => ({
    'text-field': ['format',
      ['get', 'name'], { 'font-scale': NAME_SCALE, ...nameStyle },
      '\n', {},
      ['get', 'label_percent'], {}],
    'text-max-width': NAME_MAX_EMS * NAME_SCALE,
    'text-line-height': 1.1,
    'text-anchor': 'bottom',
    'text-offset': [0, 0.55],
  });

  return [
    {
      ...base, id: PERCENT_LAYER, filter: hasStreets, paint,
      layout: { ...layout, 'text-field': ['get', 'label_percent'] },
    },
    {
      ...base, id: NAME_LAYER, paint,
      filter: ['all', hasStreets, ['==', ['get', 'name_fits'], true]],
      layout: { ...layout, ...stacked({ 'text-font': ['literal', fonts.regular], 'text-color': colors.quiet }) },
    },
    {
      ...base, id: MARKED_LAYER, filter: markedFilter([]),
      paint: { ...paint, 'text-halo-width': paint['text-halo-width'] + 0.5 },
      // The name at full strength and at any length, over everything: the reader is pointing at this one.
      layout: { ...layout, ...stacked({ 'text-font': ['literal', fonts.medium] }), 'text-allow-overlap': true },
    },
  ];
}
