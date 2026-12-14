import { util } from '../common/utilities.js';
import { CreateMapLayerTracker, filterLabelLayers } from './psMapUtilities.js';
import '../common/utilitiesSidewalk.js';
/** @typedef {import('./psMapUtilities.js').MapLayerTracker} MapLayerTracker */

/**
 * Adds labels to the map, creating one layer per label type. Resolves once all layers have loaded.
 *
 * @param {maplibregl.Map|mapboxgl.Map} map - A full-page MapLibre map, or Explore's mission-complete Mapbox one.
 * @param {GeoJSON.FeatureCollection<GeoJSON.Point>} labelData - GeoJSON FeatureCollection of labels to draw on the map.
 * @param {object} params - Properties that can change the process of choropleth creation.
 * @param {boolean} [params.highQualityFilter] - If true, only show labels from users marked as high quality.
 * @param {boolean} [params.logClicks=true] - Whether clicks should be logged.
 * @param {string} [params.uiSource] - Used to record the UI used when submitting a validation through the popup.
 * @param {{showLabel: Function}} [params.popupLabelViewer] - Shows a validation popup on labels on the map.
 * @returns {Promise<MapLayerTracker>} Promise that resolves with the mapData object.
 */
export function addLabelsToMap(map, labelData, params) {
  const colorMapping = util.misc.getLabelColors();
  const mapData = CreateMapLayerTracker();

  // Create one (empty) source + layer per label type, then populate through setLabelData — the same path a
  // viewport refetch takes — so initial load and refresh can't drift apart.
  for (const labelType of Object.keys(mapData.sortedLabels)) {
    mapData.layerNames[labelType] = createLayer(labelType);
  }
  setLabelData(map, mapData, labelData);

  // Apply the initial set of filters (incorrect is unchecked by default). Use highQualityFilter param if provided,
  // defaulting to false so labels aren't hidden before MapSidebarFilter takes over with the correct setting.
  filterLabelLayers(map, mapData, params.highQualityFilter || false);

  // Set up label hover and popup functionality.
  if (params.popupLabelViewer) {
    const allLayerNames = Object.values(mapData.layerNames);

    map.on('click', allLayerNames, async (event) => {
      await params.popupLabelViewer.showLabel(event.features[0].properties.label_id, params.uiSource);
    });

    let hoveredLab = null;
    map.on('mousemove', allLayerNames, (event) => {
      const currLab = event.features[0];
      if (hoveredLab && hoveredLab.properties.label_id !== currLab.properties.label_id) {
        map.setFeatureState({ source: hoveredLab.layer.id, id: hoveredLab.properties.label_id }, { hover: false });
        map.setFeatureState({ source: currLab.layer.id, id: currLab.properties.label_id }, { hover: true });
        hoveredLab = currLab;
      } else if (!hoveredLab) {
        map.setFeatureState({ source: currLab.layer.id, id: currLab.properties.label_id }, { hover: true });
        hoveredLab = currLab;
        map.getCanvas().style.cursor = 'pointer';
      }
    });
    map.on('mouseleave', allLayerNames, () => {
      if (hoveredLab) {
        map.setFeatureState({ source: hoveredLab.layer.id, id: hoveredLab.properties.label_id }, { hover: false });
        hoveredLab = null;
        map.getCanvas().style.cursor = '';
      }
    });
  }

  /**
   * Creates a single empty source and circle layer for the given label type.
   * @param {string} labelType - The label type key.
   * @returns {string} The layer name.
   */
  function createLayer(labelType) {
    const layerName = `labels-${labelType}`;
    map.addSource(layerName, {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: [] },
      promoteId: 'label_id',
    });
    map.addLayer({
      id: layerName,
      type: 'circle',
      source: layerName,
      layout: { visibility: 'visible' },
      paint: {
        'circle-radius': [
          'interpolate', ['exponential', 1.5], ['zoom'],
          12, ['case', ['boolean', ['feature-state', 'hover'], false], 8, 3],
          20, ['case', ['boolean', ['feature-state', 'hover'], false], 20, 8],
        ],
        'circle-opacity': 0.75,
        'circle-stroke-opacity': 0.75,
        'circle-stroke-width': 0.75,
        'circle-color': [
          'case',
          ['all', ['==', ['get', 'expired'], true], ['!=', ['get', 'has_backup'], true]], 'lightgrey',
          colorMapping[labelType].fillStyle,
        ],
        'circle-stroke-color': [
          'case',
          ['all', ['==', ['get', 'expired'], true], ['!=', ['get', 'has_backup'], true]],
          colorMapping[labelType].fillStyle,
          colorMapping[labelType].strokeStyle,
        ],
      },
    });
    return layerName;
  }

  mapData.updateLabelType = (labelId, labelType) => updateLabelType(map, mapData, labelId, labelType);
  mapData.setLabelDeleted = (labelId, deleted) => setLabelDeleted(map, mapData, labelId, deleted);

  // addSource/addLayer are synchronous, so every layer already exists here. 'sourcedataloading' can't be the
  // readiness signal: it refires on every setData, for the life of a viewport-refreshed map.
  return Promise.resolve(mapData);
}

/**
 * Hands one label type's layer its features again: the map keeps its own copy of what setData got, so a change to
 * the type's array in mapData.sortedLabels shows on the map only after this.
 * @param {maplibregl.Map} map - The map.
 * @param {MapLayerTracker} mapData - The layer tracker from CreateMapLayerTracker.
 * @param {string} labelType - The label type whose layer to redraw.
 */
function redrawType(map, mapData, labelType) {
  const features = mapData.sortedLabels[labelType];
  const source = /** @type {maplibregl.GeoJSONSource} */ (map.getSource(mapData.layerNames[labelType]));
  source.setData({ type: 'FeatureCollection', features });
}

/**
 * Moves a label to its new type's layer after an edit from the card (#3671), so the dot recolors and follows that
 * type's filter at once. A label the map hasn't loaded is left to the next fetch.
 * @param {maplibregl.Map} map - The map.
 * @param {MapLayerTracker} mapData - The layer tracker from CreateMapLayerTracker.
 * @param {number} labelId
 * @param {string} labelType - The label's new type.
 */
function updateLabelType(map, mapData, labelId, labelType) {
  for (const [oldType, features] of Object.entries(mapData.sortedLabels)) {
    const i = features.findIndex((f) => f.properties.label_id === labelId);
    if (i === -1) continue;
    if (oldType === labelType) return;
    if (!mapData.sortedLabels[labelType]) return; // A map built for a subset of types has nowhere to put it.
    const [feature] = features.splice(i, 1);
    feature.properties.label_type = labelType;
    mapData.sortedLabels[labelType].push(feature);
    redrawType(map, mapData, oldType);
    redrawType(map, mapData, labelType);
    return;
  }
}

/**
 * Takes a label off the map after a delete from the card (#3591), or puts it back after a restore. The feature is
 * kept aside so a restore needs no refetch.
 * @param {maplibregl.Map} map - The map.
 * @param {MapLayerTracker} mapData - The layer tracker from CreateMapLayerTracker.
 * @param {number} labelId
 * @param {boolean} deleted
 */
function setLabelDeleted(map, mapData, labelId, deleted) {
  mapData.deletedFeatures ??= new Map();
  if (deleted) {
    for (const [type, features] of Object.entries(mapData.sortedLabels)) {
      const i = features.findIndex((f) => f.properties.label_id === labelId);
      if (i === -1) continue;
      const [feature] = features.splice(i, 1);
      mapData.deletedFeatures.set(labelId, feature);
      redrawType(map, mapData, type);
      return;
    }
    return;
  }
  const feature = mapData.deletedFeatures.get(labelId);
  if (!feature) return;
  mapData.deletedFeatures.delete(labelId);
  const type = feature.properties.label_type;
  const features = mapData.sortedLabels[type];
  if (features.some((f) => f.properties.label_id === labelId)) return;
  features.push(feature);
  redrawType(map, mapData, type);
}

/**
 * Replaces the label data shown on the map — the one sanctioned way to swap it once addLabelsToMap has built
 * the layers. The per-type arrays in mapData.sortedLabels are emptied and refilled rather than reassigned, so
 * every reference-holder (sidebar counts, nearby-label navigator, download control) sees fresh data unre-wired.
 *
 * Layer-level state (setFilter expressions, visibility, paint) survives setData; hover feature-state doesn't,
 * which is fine — the next mousemove restores it, and setFeatureState on an absent id is a silent no-op.
 *
 * @param {maplibregl.Map} map - The map.
 * @param {MapLayerTracker} mapData - The layer tracker from CreateMapLayerTracker.
 * @param {GeoJSON.FeatureCollection<GeoJSON.Point>} labelData - GeoJSON FeatureCollection of labels to draw.
 */
export function setLabelData(map, mapData, labelData) {
  for (const features of Object.values(mapData.sortedLabels)) features.length = 0;
  for (const feature of labelData.features) {
    mapData.sortedLabels[feature.properties.label_type]?.push(feature);
  }
  for (const labelType of Object.keys(mapData.layerNames)) redrawType(map, mapData, labelType);
}
