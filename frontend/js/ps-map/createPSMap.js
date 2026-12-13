import MapboxLanguage from '@mapbox/mapbox-gl-language';
import mapboxgl from '../common/mapboxgl.js';
import i18next from 'i18next';
import { FilterSidebar } from '../common/filter-sidebar/FilterSidebar.js';
import { featureCollectionBounds } from '../common/geoBounds.js';
import { util } from '../common/utilities.js';
import { MapSidebarDrawer } from './MapSidebarDrawer.js';
import { ViewportLabelLoader } from './ViewportLabelLoader.js';
import { addCitiesToMap } from './addCitiesToMap.js';
import { addLabelsToMap, setLabelData } from './addLabelsToMap.js';
import { addRegionsToMap } from './addRegionsToMap.js';
import { addStreetsToMap } from './addStreetsToMap.js';
import { fetchLabelFeed } from './psMapUtilities.js';
import '../../css/components/choropleth.css';

/**
 * Central function that handles the creation of choropleths and maps.
 *
 * @param {object} params - Properties that can change the process of choropleth creation.
 * @param {string} params.mapName - Name of the HTML ID of the map.
 * @param {string} params.mapStyle - URL of a Mapbox style.
 * @param {string} [params.mapboxApiKey] - Mapbox API key to use for the map.
 * @param {string} [params.regionFillMode] - One of 'singleColor' or 'completionRate'.
 * @param {string|URL} [params.regionsURL] - URL of the endpoint containing region boundaries.
 * @param {string|URL} [params.completionRatesURL] - URL of the endpoint containing region completion rates.
 * @param {boolean} [params.loadCities] - Whether to load deployment cities on the map.
 * @param {boolean} [params.animateCityFit=true] - Whether the fit to all deployment cities is animated. Set false to
 *     have the world view simply appear, with no flight out from the city's own center.
 * @param {string|URL} [params.streetsURL] - URL of the endpoint containing streets.
 * @param {string|URL} [params.labelsURL] - URL of the endpoint containing labels.
 * @param {boolean} [params.viewportLabelLoading=false] - Load labels scoped to the viewport via
 *     ViewportLabelLoader, refetching as the map moves, instead of one up-front whole-feed fetch (#5002). The
 *     returned mapData carries the loader as `labelLoader` so the page can drive UI off its events. Note the
 *     all-loaded promise then resolves once the (empty) label layers exist — label data streams in afterward,
 *     and a feed failure reports through the loader's error event rather than rejecting the promise.
 * @param {object} [params.viewportLabelOptions] - Options forwarded to ViewportLabelLoader.
 * @param {boolean} [params.mobileZoomedStart=false] - On mobile devices, open the map zoomed in on the city
 *     center rather than fitted to the whole city.
 * @param {number} [params.zoomCorrection=0] - Amount to increase default zoom to account for different map dimensions.
 * @param {boolean} [params.scrollWheelZoom=true] - Whether to allow zooming with the scroll wheel.
 * @param {boolean} [params.cooperativeGestures=false] - Whether panning on touch takes two fingers.
 * @param {string} [params.mapboxLogoLocation=bottom-left] - 'top-left', 'top-right', 'bottom-left', or 'bottom-right'.
 * @param {string} [params.regionTooltip='none'] - One of 'none' or 'completionRate'.
 * @param {boolean} [params.logClicks=true] - Whether clicks should be logged when it takes you to the explore page.
 * @param {string} [params.regionFillColor] - Fill color to use if regionFillMode='singleColor'.
 * @param {number} [params.regionFillOpacity] - Fill opacity to use if regionFillMode='singleColor'
 * @param {boolean} [params.differentiateUnauditedStreets=false] - Whether to color unaudited streets differently.
 * @param {boolean} [params.interactiveStreets=false] - Whether to include hover/click interactions on the streets.
 * @param {boolean} [params.includeLabelCounts=false] - Whether to include label counts for each type in the legend.
 * @param {string} [params.navigationControlPosition='top-left'] - Position of the zoom/pitch controls on the map.
 * @param {boolean} [params.sidebarStartsCollapsed=false] - Open the page with the filter drawer closed. Narrow
 *     viewports collapse it regardless, since there it covers the map.
 * @param {string} [params.uiSource] - Records the UI used when submitting a validation through the popup.
 * @param {{showLabel: Function}} [params.popupLabelViewer] - Shows a validation popup on labels on the map.
 * @param {boolean} [params.regionHover=true] - False when the page draws its own region hover (see addRegionsToMap).
 * @param {boolean} [params.deferLabelLoading=false] - With viewportLabelLoading, build the loader but leave starting
 *     it to the page (`mapData.labelLoader.start()`), for a page that may open on a view with no labels (#6150).
 * @param {Function} [params.onRegionsReady] - Called with the map and the region FeatureCollection, its completion
 *     numbers merged onto each feature, as soon as the regions are on the map: before the streets and labels, which
 *     can take far longer.
 * @param {Function} [params.onMapReady] - Called with the map as soon as it has loaded, BEFORE the
 *     (potentially large) regions/streets/labels layers render. Use this to mount map-bound UI
 *     early (e.g. the LabelMap search box) instead of waiting on the returned all-loaded promise.
 * @returns {Promise} - Promise that resolves once all components of the map have loaded, with
 *     `[map, regions, cities, streetCounts, mapData]`; `regions` is the FeatureCollection `onRegionsReady` got.
 */
export function createPSMap(params) {
  // Set default parameters.
  params.logClicks ??= true;
  params.scrollWheelZoom ??= true;
  params.regionTooltip ??= 'none';
  params.differentiateUnauditedStreets ??= false;

  // Create the map.
  let map;
  const loadMapParams = util.fetchJson('/cityMapParams');
  const mapLoaded = loadMapParams.then(createMap).then((newMap) => {
    map = newMap; // Assign the returned map to the map variable.

    // mapbox-gl resizes itself only on the window's resize event, but a full-window map is sized in dvh, which
    // changes when a mobile browser's toolbar collapses — the layout viewport doesn't move, so no resize event
    // fires and the GL canvas is left at a stale size with mis-hit-tested clicks. Observing the container catches
    // that as well as every case the window event already covered.
    const mapContainer = document.getElementById(params.mapName);
    if (mapContainer && window.ResizeObserver) {
      let resizeFrame = null;
      new ResizeObserver(() => {
        cancelAnimationFrame(resizeFrame);
        resizeFrame = requestAnimationFrame(() => map.resize());
      }).observe(mapContainer);
    }

    // Show the sidebar early (in its disabled/loading state) so it's visible while data loads.
    // Also shift the map center to account for the sidebar covering part of the map.
    const sidebar = document.getElementById('filter-sidebar');
    if (sidebar) {
      // Before it shows: the sections a reader folded (#6150) would otherwise sit open until the label feed lands
      // and MapSidebarFilter builds the controller, then fold under their eyes.
      FilterSidebar.restoreFolds(sidebar);
      sidebar.classList.remove('ps-invisible');
      sidebar.classList.add('filter-sidebar--loading');
      // Built here, not alongside MapSidebarFilter: that waits on the label feed, and the drawer's reopen button
      // is the only way back to the filters once it starts collapsed. Suppress the slide for the first frame so
      // a drawer that opens closed doesn't wipe across the map on load.
      sidebar.classList.add('filter-sidebar--no-transition');
      // Not retained: it binds to the sidebar's own controls, which keep it alive.
      new MapSidebarDrawer(map, sidebar, { startCollapsed: Boolean(params.sidebarStartsCollapsed) });
      requestAnimationFrame(() => sidebar.classList.remove('filter-sidebar--no-transition'));
    }

    // Mount map-bound UI (e.g. the LabelMap search box) now, while the map is ready but the data
    // layers are still loading. Labels alone can be tens of MB (Seattle ~87 MB), so deferring this
    // to the all-loaded promise leaves the control missing for many seconds and then shoves the
    // sidebar down when it finally appears — worse over the network than on localhost (#4370/#4447).
    // Guarded so a failure in the page's callback can't reject this promise and break the data layers.
    if (params.onMapReady) {
      try {
        params.onMapReady(map);
      } catch (e) {
        console.error('onMapReady callback failed', e);
      }
    }

    return map;
  });

  // Render the regions on the map if applicable. The fetches are kept inside the guard so callers that omit
  // these URLs (e.g. the shared-label minimap) don't fire a stray fetch of `undefined` at the current page.
  let renderRegions;
  // Extent the labels live in; ViewportLabelLoader stops fetching once covered. Streets and regions both,
  // since /labels/all joins street_edge_region without excluding deleted regions — it serves labels the
  // regions feed has no polygon for (3.9k of them in Seattle, up to 1.7 km outside its live extent).
  // Empty feeds (a city before its regions are imported, ?regions= naming none) leave it null, and the loader
  // then simply never latches.
  let labelDataBounds = null;
  const extendLabelDataBounds = (featureCollection) => {
    const bounds = featureCollectionBounds(featureCollection);
    if (bounds.isEmpty()) return;
    labelDataBounds = labelDataBounds ? labelDataBounds.extend(bounds) : bounds;
  };
  if (params.regionsURL && params.completionRatesURL) {
    const loadRegions = util.fetchJson(params.regionsURL);
    const loadCompletionRates = util.fetchJson(params.completionRatesURL);
    renderRegions = Promise.all([mapLoaded, loadRegions, loadCompletionRates]).then((data) => {
      addRegionsToMap(map, data[1], data[2], params);
      extendLabelDataBounds(data[1]);
      // Guarded like onMapReady: a failure in the page's callback must not take the streets and labels with it.
      if (params.onRegionsReady) {
        try {
          params.onRegionsReady(map, data[1]);
        } catch (e) {
          console.error('onRegionsReady callback failed', e);
        }
      }
      return data[1];
    });
  }

  // Render deployment cities on the map if applicable.
  let renderCities;
  if (params.loadCities) {
    const loadCities = util.fetchJson('/v3/api/cities?filetype=geojson');
    renderCities = Promise.all([mapLoaded, loadCities]).then((data) => {
      addCitiesToMap(map, data[1], params);
    });
  }

  // Render the streets on the map if applicable.
  let renderStreets;
  if (params.streetsURL) {
    const loadStreets = util.fetchJson(params.streetsURL);
    renderStreets = Promise.all([mapLoaded, renderRegions, loadStreets]).then((data) => {
      extendLabelDataBounds(data[2]);
      return addStreetsToMap(map, data[2], params);
    });
  }

  // Render the labels on the map if applicable.
  let renderLabels;
  if (params.labelsURL && params.viewportLabelLoading) {
    // Regions are awaited directly, not just via renderStreets, which callers may omit.
    renderLabels = Promise.all([mapLoaded, renderStreets, renderRegions]).then(async (data) => {
      // Layers are created empty and filled by the loader, so filters, visibility, and the popup handlers bind
      // once and persist across viewport refetches.
      const mapData = await addLabelsToMap(map, { type: 'FeatureCollection', features: [] }, params);
      // Streets carry no label filters, so their counts are settled the moment they load; park them on the tracker
      // for the sidebar to render alongside the counts it facets itself.
      mapData.streetCounts = data[1];
      const loader = new ViewportLabelLoader(map, params.labelsURL,
        { dataBounds: labelDataBounds, ...params.viewportLabelOptions });
      loader.onData((featureCollection) => setLabelData(map, mapData, featureCollection));
      // The page drives its own UI (loading overlay, counts, retry, zoom hint) off the loader's events.
      mapData.labelLoader = loader;
      if (!params.deferLabelLoading) loader.start();
      return mapData;
    });
  } else if (params.labelsURL) {
    const loadLabels = fetchLabelFeed(params.labelsURL);
    renderLabels = Promise.all([mapLoaded, renderStreets, loadLabels]).then(async (data) => {
      const mapData = await addLabelsToMap(map, data[2], params);
      // Streets carry no label filters, so their counts are settled the moment they load; park them on the tracker
      // for the sidebar to render alongside the counts it facets itself.
      mapData.streetCounts = data[1];
      return mapData;
    });
  }

  // Resolves once everything on the map has loaded. Failure is the caller's to report: it owns the page's error UI.
  return Promise.all([mapLoaded, renderRegions, renderCities, renderStreets, renderLabels]);

  /**
   * Create the Mapbox map object and attach a custom logging function to it.
   * @param {Record<string, any>} mapParamData - Map configuration parameters from the /cityMapParams endpoint.
   * @returns {Promise} - Promise that resolves with the Mapbox map once it has loaded.
   */
  function createMap(mapParamData) {
    params.zoomCorrection ||= 0;
    mapParamData.default_zoom = mapParamData.default_zoom + params.zoomCorrection;

    // Mobile opens zoomed in on the city center rather than fitted to the whole city: with viewport label
    // loading the initial fetch then covers a region, not the entire feed (#5002). 14 shows a few blocks
    // and sits above ViewportLabelLoader's default zoom floor, so labels are visible immediately. Deep links
    // still win — the URL viewport is applied after construction (applyUrlViewport in the page's onMapReady).
    if (params.mobileZoomedStart && util.isMobile()) {
      mapParamData.default_zoom = Math.max(mapParamData.default_zoom, 14);
    }

    mapboxgl.accessToken = params.mapboxApiKey;
    const newMap = new mapboxgl.Map({
      container: params.mapName, // HTML container ID
      style: params.mapStyle,
      center: [mapParamData.city_center.lng, mapParamData.city_center.lat],
      zoom: mapParamData.default_zoom,
      minZoom: 8.25,
      maxZoom: 19,
      maxBounds: [
        [mapParamData.southwest_boundary.lng, mapParamData.southwest_boundary.lat],
        [mapParamData.northeast_boundary.lng, mapParamData.northeast_boundary.lat],
      ],
      scrollZoom: params.scrollWheelZoom,
      cooperativeGestures: params.cooperativeGestures,
      locale: { 'TouchPanBlocker.Message': i18next.t('common:map-two-finger-pan') },
    });
    newMap.addControl(new MapboxLanguage({ defaultLanguage: i18next.t('common:mapbox-language-code') }));
    const navPosition = params.navigationControlPosition || 'top-left';
    newMap.addControl(new mapboxgl.NavigationControl({ visualizePitch: true }),
      /** @type {mapboxgl.ControlPosition} */ (navPosition));

    // Move the Mapbox logo if necessary.
    if (['top-left', 'top-right', 'bottom-right'].includes(params.mapboxLogoLocation)) {
      const mapboxLogoElem = document.querySelector(`#${params.mapName} .mapboxgl-ctrl-logo`).parentElement;
      const newParentElement = document.querySelector(`#${params.mapName} .mapboxgl-ctrl-${params.mapboxLogoLocation}`);
      const attributionElem = newParentElement.querySelector(`#${params.mapName} .mapboxgl-ctrl-attrib`);
      // Add above the other attribution if they are in the same corner, o/w just add it to that corner.
      if (attributionElem) {
        newParentElement.insertBefore(mapboxLogoElem, attributionElem);
      } else {
        newParentElement.appendChild(mapboxLogoElem);
      }
    }

    // From manual testing, it looks best to hide the loading spinner at this point.
    document.getElementById('page-loading')?.style.setProperty('display', 'none');

    // Create a promise that resolves when the map has loaded.
    return new Promise((resolve) => {
      if (newMap.loaded()) {
        resolve(newMap);
      } else {
        newMap.on('load', () => {
          resolve(newMap);
        });
      }
    });
  }
}
