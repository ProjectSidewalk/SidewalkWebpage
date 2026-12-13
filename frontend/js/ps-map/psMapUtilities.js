import { geometryBounds } from '../common/geoBounds.js';
import { util } from '../common/utilities.js';
import '../common/utilitiesSidewalk.js';
/** @typedef {import('./ViewportLabelLoader.js').ViewportLabelLoader} ViewportLabelLoader */

/**
 * Logs clicks on a link inside a map popup. The link is built fresh every time its popup opens, so the listener
 * sits on the map's container (which is always there) and checks each click for the link.
 * @param {mapboxgl.Map} map - The map whose popups hold the link.
 * @param {string} selector - CSS selector matching the popup link.
 * @param {(link: Element) => string} activityFor - Builds the webpage_activity string for the clicked link.
 */
export function logPopupLinkClicks(map, selector, activityFor) {
  const container = map.getContainer();
  container.addEventListener('click', (event) => {
    const link = /** @type {Element} */ (event.target).closest(selector);
    if (link && container.contains(link)) window.logWebpageActivity(activityFor(link));
  });
}

/**
 * Fetches a label feed, rejecting with an error that says what actually went wrong.
 *
 * The feed is streamed from the database under a chunked 200 (#3932), so the status and headers are committed
 * before the rows are read. A mid-flight failure therefore arrives as a *truncated body under a success status* —
 * `response.ok` cannot see it, and the JSON parse is what throws. A plain JSON parse error would look identical to
 * a malformed payload, which is why this reports the two cases separately.
 *
 * @param {string|URL} url - The label feed endpoint.
 * @param {object} [options]
 * @param {AbortSignal} [options.signal] - Optional abort signal, so a superseded viewport fetch can be cancelled.
 * @returns {Promise<GeoJSON.FeatureCollection<GeoJSON.Point>>} The parsed GeoJSON FeatureCollection.
 */
export async function fetchLabelFeed(url, { signal } = {}) {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`Label feed ${url} failed with HTTP ${response.status}.`);
  try {
    return await response.json();
  } catch (e) {
    if (e.name === 'AbortError') throw e; // Cancellation isn't a feed failure; callers must tell them apart.
    throw new Error(`Label feed ${url} returned an unreadable body (truncated stream?): ${e.message}`, { cause: e });
  }
}

/**
 * Toggles the visibility of a label type layer on the map.
 * @param {string} labelType - The label type key (e.g., 'CurbRamp').
 * @param {boolean} visible - Whether the layer should be visible.
 * @param {mapboxgl.Map} map - The Mapbox map object.
 * @param {MapLayerTracker} mapData - The layer tracker from CreateMapLayerTracker.
 */
export function toggleLabelLayer(labelType, visible, map, mapData) {
  const layerName = mapData.layerNames[labelType];
  if (layerName && map.getLayer(layerName)) {
    map.setLayoutProperty(layerName, 'visibility', visible ? 'visible' : 'none');
  }
}

/**
 * Builds and applies Mapbox filter expressions to all label layers based on the current filter state in mapData.
 * @param {mapboxgl.Map} map - The Mapbox map object.
 * @param {MapLayerTracker} mapData - The layer tracker containing current filter state.
 * @param {boolean} highQualityFilter - Whether to apply the high-quality user filter.
 */
export function filterLabelLayers(map, mapData, highQualityFilter) {
  // Build severity sub-filter: show labels whose severity matches any enabled toggle.
  /** @type {Array<any>} */
  const sevFilter = ['any'];
  for (const [sev, enabled] of Object.entries(mapData.severities)) {
    if (enabled) {
      if (Number(sev) === 0) {
        sevFilter.push(['==', ['get', 'severity'], null]);
      } else {
        sevFilter.push(['==', ['get', 'severity'], Number(sev)]);
      }
    }
  }
  // If no severities are selected, create a filter that matches nothing.
  if (sevFilter.length === 1) sevFilter.push(false);

  // Build validation sub-filter.
  const valFilter = [
    'any',
    ['all', mapData.correct, ['==', ['get', 'correct'], true]],
    ['all', mapData.incorrect, ['==', ['get', 'correct'], false]],
    [
      'all', mapData.unsure,
      ['==', ['get', 'correct'], null],
      ['==', ['get', 'has_validations'], true],
    ],
    [
      'all', mapData.unvalidated,
      ['==', ['get', 'correct'], null],
      ['==', ['get', 'has_validations'], false],
    ],
  ];

  // Build the base filter combining severity, validation, and optionally high-quality user filters.
  /** @type {Array<any>} */
  const baseFilter = ['all', sevFilter, valFilter];
  if (highQualityFilter) {
    baseFilter.push(['any', mapData.lowQualityUsers, ['==', ['get', 'high_quality_user'], true]]);
  }
  // Admin-only: restrict to labels with no Administrator/Owner validation when the toggle is on (#4243).
  if (mapData.notAdminValidated) {
    baseFilter.push(['==', ['get', 'has_admin_validation'], false]);
  }
  // Who placed the label (#6105), from the feed's ai_generated, which is the labeler's role. Before the spotlight
  // below, so a deep-linked label stays visible whoever placed it.
  if (mapData.sourceAiPlaced !== null && mapData.sourceAiPlaced !== undefined) {
    baseFilter.push(['==', ['get', 'ai_generated'], mapData.sourceAiPlaced]);
  }

  // The label the popup is currently spotlighting bypasses every filter: a deep-linked or arrow-paged label must
  // stay visible even when the active filters (e.g. the default incorrect/low-quality exclusions) would hide it.
  const withSpotlight = (filter) => (mapData.spotlightLabelId
    ? ['any', filter, ['==', ['get', 'label_id'], mapData.spotlightLabelId]]
    : filter);

  // Apply per-layer, appending a tag sub-filter when that label type has active tags.
  for (const [labelType, layerName] of Object.entries(mapData.layerNames)) {
    if (!map.getLayer(layerName)) continue;

    const selectedTags = mapData.selectedTags[labelType];
    if (selectedTags && selectedTags.size > 0) {
      const tagFilter = ['any', ...Array.from(selectedTags).map((t) => ['in', t, ['get', 'tags']])];
      map.setFilter(layerName, withSpotlight([...baseFilter, tagFilter]));
    } else {
      map.setFilter(layerName, withSpotlight(baseFilter));
    }
  }
}

/**
 * The Mapbox expression matching each of a street's three audit states (#4384): audited (has an audit on current
 * imagery), outdated (audited before, but newer imagery exists), or unaudited (neither property set). Held in one
 * place because both the layer's filter and its width read them, and a street matching two would be a contradiction.
 */
const STREET_STATE_FILTERS = {
  audited: ['==', ['get', 'audited'], true],
  outdated: ['==', ['get', 'outdated'], true],
  unaudited: ['all', ['!=', ['get', 'audited'], true], ['!=', ['get', 'outdated'], true]],
};

/**
 * The street layer's line-width expression, thickening one audit state if asked.
 *
 * Emphasis borrows the pointer-hover thickness rather than a size of its own, so a state called out from the sidebar
 * looks like the same street a mapper would get by hovering it on the map.
 *
 * @param {?string} [emphasizedState=null] - An audit state to thicken (a `STREET_STATE_FILTERS` key), or null for none.
 * @returns {Array} A Mapbox zoom-interpolated line-width expression.
 */
export function streetLineWidth(emphasizedState = null) {
  const emphasized = emphasizedState ? STREET_STATE_FILTERS[emphasizedState] : null;
  const atZoom = (thick, thin) => (emphasized
    ? ['case', ['boolean', ['feature-state', 'hover'], false], thick, emphasized, thick, thin]
    : ['case', ['boolean', ['feature-state', 'hover'], false], thick, thin]);

  return ['interpolate', ['linear'], ['zoom'], 12, atZoom(3, 1), 15, atZoom(7, 3)];
}

/**
 * Thickens every street in one audit state, for as long as its sidebar row is hovered or focused (#5258).
 *
 * A repaint rather than per-feature state: the three states cover the whole city, and setting feature-state on
 * thousands of features per pointer entry would cost far more than swapping one paint expression. Mapbox transitions
 * the width for free, so the change reads as a swell rather than a jump.
 *
 * @param {mapboxgl.Map} map - The Mapbox map object.
 * @param {?string} streetState - The audit state to thicken, or null to return every street to its normal width.
 */
export function emphasizeStreetState(map, streetState) {
  if (!map.getLayer('streets')) return;
  map.setPaintProperty('streets', 'line-width', streetLineWidth(streetState));
}

/**
 * Whether any of the given layers draws something at, or within a few pixels of, a point on the map. For a layer
 * beneath them that must stand down wherever they are (#6150): the slack makes a near miss of a small dot count as
 * the dot, which is what the reader was aiming at.
 *
 * Usage: `layersAtPoint(map, [...Object.values(mapData.layerNames), 'streets'], event.point)`.
 *
 * @param {mapboxgl.Map} map - The Mapbox map object.
 * @param {string[]} layerIds - The layers to ask; ids the map does not have (yet) are skipped.
 * @param {{x: number, y: number}} point - A point on the canvas, as a Mapbox mouse event's `point`.
 * @param {number} [slackPx=4] - How far around the point still counts.
 * @returns {boolean} Whether a visible feature of one of the layers is there.
 */
export function layersAtPoint(map, layerIds, point, slackPx = 4) {
  const layers = layerIds.filter((id) => id && map.getLayer(id));
  if (layers.length === 0) return false;
  const box = /** @type {[[number, number], [number, number]]} */ (
    [[point.x - slackPx, point.y - slackPx], [point.x + slackPx, point.y + slackPx]]);
  return map.queryRenderedFeatures(box, { layers }).length > 0;
}

/**
 * Filters the street layer based on the audited/outdated/unaudited street checkboxes.
 *
 * On pages without the outdated checkbox, outdated streets follow the audited checkbox.
 * @param {mapboxgl.Map} map - The Mapbox map object.
 * @param {string[]} [heldBack=[]] - Checkbox ids whose streets stay off the map though their row is checked: the
 *     Label Map's default streets while the map is zoomed too far out for them (#6150).
 */
export function filterStreetLayer(map, heldBack = []) {
  const checkbox = (id) => /** @type {?HTMLInputElement} */ (document.getElementById(id));
  const shown = (id) => (heldBack.includes(id) ? false : checkbox(id)?.checked);
  const includeAudited = shown('audited-street');
  const includeOutdated = checkbox('outdated-street') ? shown('outdated-street') : includeAudited;
  const includeUnaudited = shown('unaudited-street');

  const included = [];
  if (includeAudited) included.push(STREET_STATE_FILTERS.audited);
  if (includeOutdated) included.push(STREET_STATE_FILTERS.outdated);
  if (includeUnaudited) included.push(STREET_STATE_FILTERS.unaudited);

  if (included.length === 0) {
    map.setLayoutProperty('streets', 'visibility', 'none');
  } else {
    map.setLayoutProperty('streets', 'visibility', 'visible');
    map.setFilter('streets', included.length === 3 ? null : ['any', ...included]);
  }
}

/**
 * The filter state and per-type label layers that a label map's sidebar, popup, and loader share.
 * @typedef {object} MapLayerTracker
 * @property {boolean} correct
 * @property {boolean} incorrect
 * @property {boolean} unsure
 * @property {boolean} unvalidated
 * @property {boolean} lowQualityUsers
 * @property {boolean} notAdminValidated
 * @property {?string} source - The label source shown (#6105), a `LabelSource` name; null on a map without one.
 * @property {?boolean} sourceAiPlaced - Which labels that source keeps: true the AI's, false people's, null all.
 * @property {?number} spotlightLabelId
 * @property {Record<number, boolean>} severities
 * @property {Record<string, Set<string>>} selectedTags
 * @property {Record<string, GeoJSON.Feature<GeoJSON.Point>[]>} sortedLabels
 * @property {Record<string, string>} layerNames
 * @property {(labelId: number, labelType: string) => void} [updateLabelType] - Set by addLabelsToMap; moves a
 *   label to another type's layer after its type is edited (#3671).
 * @property {(labelId: number, deleted: boolean) => void} [setLabelDeleted] - Set by addLabelsToMap; drops or
 *   restores a label deleted from the card (#3591).
 * @property {Map<number, GeoJSON.Feature<GeoJSON.Point>>} [deletedFeatures] - Held for setLabelDeleted's restore.
 * @property {{audited: number, outdated: number, unaudited: number}} [streetCounts] - Set once the streets load.
 * @property {ViewportLabelLoader} [labelLoader] - Set on maps that load labels by viewport.
 */

/**
 * Creates and returns the mapData object that tracks filter state and layer references.
 * @returns {MapLayerTracker} The initialized map data tracker.
 */
export function CreateMapLayerTracker() {
  const mapData = /** @type {MapLayerTracker} */ ({});

  // Validation filter state (matches default checked checkboxes in the sidebar).
  mapData.correct = true;
  mapData.incorrect = false;
  mapData.unsure = true;
  mapData.unvalidated = true;
  mapData.lowQualityUsers = false;
  // Admin-only filter (#4243): when true, restrict to labels not yet validated by an Administrator/Owner. Defaults
  // to off so the shared filter logic is a no-op on the public LabelMap, where the control isn't rendered.
  mapData.notAdminValidated = false;
  // Who placed the labels shown (#6105). No filter until MapSidebarFilter reads the sidebar's source, so a map whose
  // sidebar carries none shows every label.
  mapData.source = null;
  mapData.sourceAiPlaced = null;
  // Label ID the label popup is spotlighting (or null). That one label bypasses all filters in filterLabelLayers so
  // the dot a user explicitly asked to see (deep link, arrow paging) can't be hidden by the current filter state.
  mapData.spotlightLabelId = null;

  // Severity filter state (all enabled by default).
  mapData.severities = { 0: true, 1: true, 2: true, 3: true };

  // Tag filter state: maps label type -> Set of active tag strings. Empty set = no tag filter.
  mapData.selectedTags = {};

  // One flat array of features and one layer name string per label type.
  mapData.sortedLabels = {};
  mapData.layerNames = {};
  for (const labelType of util.misc.VALID_LABEL_TYPES) {
    mapData.sortedLabels[labelType] = [];
    mapData.layerNames[labelType] = '';
    mapData.selectedTags[labelType] = new Set();
  }
  return mapData;
}

/**
 * Searches for a region id in the query string. If found, frames the map on that region.
 * @param {mapboxgl.Map} map - The Mapbox map object.
 */
export function setRegionFocus(map) {
  const regionId = util.getURLParameter('regionId');
  // Small timeout to allow map to load before focusing on region.
  setTimeout(() => {
    if (regionId && map.getLayer('region-polygons')) {
      const region = map.queryRenderedFeatures({ layers: ['region-polygons'] })
        .filter((f) => f.id === Number(regionId))[0];
      // Fitting the region's own bounds frames regions of every size, where one zoom level can only suit one.
      if (region) map.fitBounds(geometryBounds(region.geometry), { padding: 40 });
    }
  }, 250);
}
