import maplibregl from '../common/maplibregl.js';
import i18next from 'i18next';
import { peopleCount, showAiCaptions } from '../common/statCaption.js';
import { util } from '../common/utilities.js';
import { logPopupLinkClicks } from './psMapUtilities.js';
import '../common/utilitiesMath.js';

/**
 * Adds cities to the map as circles and returns a promise.
 *
 * @param {maplibregl.Map} map - The map.
 * @param {GeoJSON.FeatureCollection<GeoJSON.Point>} citiesData - GeoJSON object containing cities to draw on the map.
 * @param {object} params - Properties that can change the process of choropleth creation.
 * @param {string} params.mapName - Name of the HTML ID of the map.
 * @param {boolean} [params.logClicks] - Whether to log click activity.
 * @param {boolean} [params.animateCityFit=true] - Whether the fit to all deployment cities is animated.
 * @returns {Promise<void>} Promise that resolves when the cities have been added to the map.
 */
export function addCitiesToMap(map, citiesData, params) {
  const CITIES_LAYER_NAME = 'cities';

  // Colors from: https://github.com/ProjectSidewalk/Design
  const CIRCLE_CONFIG = {
    fillColor: '#78B9AB', // Project Sidewalk green
    fillOpacity: 0.7,
    strokeColor: '#548177',
    strokeWidth: 1,
    strokeOpacity: 1,
    radius: 6,
    hoverFillColor: '#FBD78B', // Project Sidewalk yellow
    hoverStrokeColor: '#b8a06b',
    privateFillColor: '#EB734D', // Project Sidewalk orange
    privateFillOpacity: 0.4,
    privateStrokeColor: '#C85B3A',  // Darker orange for stroke
    privateStrokeOpacity: 0.5,
    privateRadius: 5,
  };

  // Hide a few deployments for now that are covering up legitimate deployments.
  citiesData.features = citiesData.features
    .filter((city) => !['crowdstudy', 'validation-study', 'la-piedad-old'].includes(city.properties.city_id));

  // Render cities as circles.
  map.addSource(CITIES_LAYER_NAME, {
    type: 'geojson',
    data: citiesData,
    promoteId: 'city_id',  // Use cityId as the feature identifier for state management
  });
  map.addLayer({
    id: CITIES_LAYER_NAME,
    type: 'circle',
    source: CITIES_LAYER_NAME,
    paint: {
      'circle-radius': [
        'case',
        ['==', ['get', 'visibility'], 'private'],
        CIRCLE_CONFIG.privateRadius,
        CIRCLE_CONFIG.radius,
      ],
      'circle-color': [
        'case',
        ['boolean', ['feature-state', 'hover'], false],
        CIRCLE_CONFIG.hoverFillColor,
        ['==', ['get', 'visibility'], 'private'],
        CIRCLE_CONFIG.privateFillColor,
        CIRCLE_CONFIG.fillColor,
      ],
      'circle-opacity': [
        'case',
        ['==', ['get', 'visibility'], 'private'],
        CIRCLE_CONFIG.privateFillOpacity,
        CIRCLE_CONFIG.fillOpacity,
      ],
      'circle-stroke-width': CIRCLE_CONFIG.strokeWidth,
      'circle-stroke-opacity': [
        'case',
        ['==', ['get', 'visibility'], 'private'],
        CIRCLE_CONFIG.privateStrokeOpacity,
        CIRCLE_CONFIG.strokeOpacity,
      ],
      'circle-stroke-color': [
        'case',
        ['boolean', ['feature-state', 'hover'], false],
        CIRCLE_CONFIG.hoverStrokeColor,
        ['==', ['get', 'visibility'], 'private'],
        CIRCLE_CONFIG.privateStrokeColor,
        CIRCLE_CONFIG.strokeColor,
      ],
    },
  });

  // Add filter/hover effects and fit the map to our cities.
  addHoverEffects();
  addClickHandlers();
  fitMapToCities();

  /**
   * Adds hover effects to city circles. Changes circle appearance on mouse enter/leave.
   */
  function addHoverEffects() {
    let hoveredCityId = null;

    // Change cursor on hover and update feature state.
    map.on('mousemove', CITIES_LAYER_NAME, (e) => {
      map.getCanvas().style.cursor = 'pointer';
      const currCity = e.features[0];

      // If a different city was being hovered before, update the state for each.
      if (hoveredCityId !== null && hoveredCityId !== currCity.id) {
        map.setFeatureState({ source: CITIES_LAYER_NAME, id: hoveredCityId }, { hover: false });
        hoveredCityId = currCity.id;
        map.setFeatureState({ source: CITIES_LAYER_NAME, id: hoveredCityId }, { hover: true });
      } else if (hoveredCityId === null) {
        // If no city was being hovered before, just update the current one.
        hoveredCityId = currCity.id;
        map.setFeatureState({ source: CITIES_LAYER_NAME, id: hoveredCityId }, { hover: true });
      }
    });

    // Reset cursor and styling when leaving.
    map.on('mouseleave', CITIES_LAYER_NAME, () => {
      if (hoveredCityId !== null) {
        map.setFeatureState({ source: CITIES_LAYER_NAME, id: hoveredCityId }, { hover: false });
        hoveredCityId = null;
        map.getCanvas().style.cursor = '';
      }
    });
  }

  /**
   * Adds click event handlers to the map for displaying city statistics in a popup.
   *
   * When a city feature is clicked, fetches overall stats from the API, clones and populates a popup template, and
   * displays it at the clicked location. Handles both public and private deployments, showing an appropriate message
   * or link. Also logs click activity if enabled.
   */
  function addClickHandlers() {
    const cityPopup = new maplibregl.Popup({
      focusAfterOpen: false,
      closeButton: true,
      closeOnClick: true,
      className: 'deployment-popup',
    });

    // Counts clicks so a slow stats fetch for one city can't overwrite the popup of a city clicked after it.
    let latestClick = 0;
    map.on('click', CITIES_LAYER_NAME, async (e) => {
      const thisClick = ++latestClick;
      const feature = e.features[0];
      const properties = feature.properties;
      const coordinates = /** @type {[number, number]} */ (/** @type {GeoJSON.Point} */ (feature.geometry).coordinates);

      // The API withholds a url for every deployment that isn't publicly launched (#5259), so branch on the url
      // rather than on `visibility`. That keeps the client from disagreeing with the server about which cities
      // those are: a third status value would otherwise land here still reaching for a url that isn't there.
      const isPublicDeployment = Boolean(properties.url);

      // Immediately show a simple loading message.
      const loadingMessage = i18next.t('common:cities-map.loading-stats');
      cityPopup.setLngLat(coordinates).setHTML(`<div class="popup-loading">${loadingMessage}</div>`).addTo(map);

      const template = /** @type {HTMLTemplateElement} */ (document.getElementById('city-popup-template'));
      const popupContent = /** @type {DocumentFragment} */ (template.content.cloneNode(true));

      // Populate the parts of the template that do not depend on the stats API.
      popupContent.querySelector('.popup-title').textContent = properties.city_name_formatted;
      const exploreLink = /** @type {HTMLAnchorElement} */ (popupContent.querySelector('.popup-link'));
      if (!isPublicDeployment) {
        const privateMessage = document.createElement('div');
        privateMessage.className = 'popup-private-message';
        privateMessage.textContent = i18next.t('common:cities-map.private-deployment');
        exploreLink.replaceWith(privateMessage);
        // The stats come from the deployment's own API, so with no url there is nothing to ask. Drop the grid
        // rather than leave three placeholder dashes standing where numbers used to be.
        popupContent.querySelector('.popup-stats-grid').remove();
      } else {
        exploreLink.href = `${properties.url}/explore`;
        exploreLink.setAttribute('cityId', properties.city_id);
        exploreLink.textContent = i18next.t('common:cities-map.explore', { cityName: properties.city_name_short });
      }

      if (isPublicDeployment) {
        try {
          // We only TRY to fetch and populate the stats.
          // On localhost, for testing, I've just been using the following (otherwise we run into CORS issues):
          // const response = await fetch(`v3/api/overallStats`);
          const response = await fetch(`${properties.url}/v3/api/overallStats`);
          if (!response.ok) throw new Error('Network response was not ok');
          const stats = await response.json();

          // If successful, fill in the stat values.
          // People's work is the big number; AI's share goes in the caption (statCaption.js).
          const aiLabels = stats.labels?.count_from_ai ?? 0;
          popupContent.querySelector('[data-stat="distance"]').textContent = formatDistance(stats.km_mapped || 0);
          popupContent.querySelector('[data-stat="labels"]').textContent
            = formatNumber(peopleCount(stats.labels?.count, aiLabels));
          // overallStats nests validation totals under combined/human/ai (#4591).
          popupContent.querySelector('[data-stat="validations"]').textContent = formatNumber(
            stats.validations.human?.total_validations || 0,
          );
          showAiCaptions(popupContent, { labels: aiLabels, validations: stats.validations.ai?.total_validations });
        } catch (error) {
          // If the fetch fails, just log the error. The popup will still be shown,
          // but the stats will be the default placeholder values from the template.
          console.error('Failed to fetch city stats:', error);
        }
      }

      // Finally, update the popup with the content, which will have stats if they loaded.
      if (thisClick !== latestClick) return;
      cityPopup.setDOMContent(popupContent);
    });

    // Logging functionality.
    if (params.logClicks) {
      logPopupLinkClicks(map, '.city-selection-trigger',
        (link) => `Click_module=${params.mapName}_cityId=${link.getAttribute('cityId')}`);
    }
  }

  /**
   * Formats a number with commas.
   * @param {number} num
   * @returns {string}
   */
  function formatNumber(num) {
    return i18next.t('common:format-number', { val: num });
  }

  /**
   * Formats distance as either kilometers or miles based on the user's measurement system.
   * @param {number} km
   * @returns {string}
   */
  function formatDistance(km) {
    // A decimal place only while the figure is small enough for it to say anything.
    const isSmall = Math.round(util.isMetric() ? km : util.math.kmsToMiles(km)) < 10;
    return util.longDistanceToString(km, isSmall ? 1 : 0);
  }

  /**
   * Fit the map view to show all cities. Calculates bounds and adjusts map viewport.
   */
  function fitMapToCities() {
    // Set different zoom restrictions than our other maps, since we're zooming out so far.
    map.setMinZoom(null);
    map.setMaxZoom(10);
    map.setMaxBounds(null);

    // Extend bounds to include all cities.
    if (citiesData.features.length === 0) return;
    const bounds = new maplibregl.LngLatBounds();
    citiesData.features.forEach((city) => {
      const [lng, lat] = city.geometry.coordinates;
      bounds.extend([lng, lat]);
    });
    // A map that isn't the reason the page was opened shouldn't perform on arrival: pages that build this one
    // mid-scroll ask for the world view outright rather than flying out to it from the city's own center.
    map.fitBounds(bounds, { padding: 50, animate: params.animateCityFit !== false });
  }

  // Return promise that is resolved once all the layers have been added to the map.
  return new Promise((/** @type {(value?: void) => void} */ resolve) => {
    if (map.getLayer(CITIES_LAYER_NAME)) {
      resolve();
    } else {
      map.on('sourcedataloading', () => {
        if (map.getLayer(CITIES_LAYER_NAME)) {
          resolve();
        }
      });
    }
  });
}
