/**
 * The Mapbox map inside the mission-complete modal. It shows the streets the user worked on, split into three tiers
 * (the just-finished mission, the user's earlier missions, and everyone's community progress), plus the labels the user
 * placed during the mission and, on a user-defined route, start/finish flags at the route's ends. The view is framed to
 * the streets from the mission that just finished, or, when that mission finished the neighborhood for everyone
 * (#6039), to the whole neighborhood with the finishing street highlighted and called out.
 */

import MapboxLanguage from '@mapbox/mapbox-gl-language';
import mapboxgl from '../../common/mapboxgl.js';
import * as turf from '@turf/turf';
import i18next from 'i18next';
import { util } from '../../common/utilities.js';
import { addLabelsToMap } from '../../ps-map/addLabelsToMap.js';
/** @typedef {import('../region/RegionModel.js').RegionModel} RegionModel */
/** @typedef {import('../task/TaskContainer.js').TaskContainer} TaskContainer */

export class ModalMissionCompleteMap {
  #regionModel;
  #taskContainer;
  #mapPromise;
  #labelLayerNames = [];
  #flagMarkers = [];
  #finishingCallout = null;
  #explorerRaf = null;
  #explorerLingerTimeout = null;
  /** The one registration of the route images, so overlapping redraws share it rather than add them twice. */
  #routeIcons = null;

  // The three street tiers, drawn bottom-to-top. Colors come from CSS so the map matches the legend.
  static #STREET_TIERS = [
    { id: 'mc-street-community', colorVar: '--mc-line-community', width: 3 },
    { id: 'mc-street-previous', colorVar: '--mc-line-previous', width: 4 },
    { id: 'mc-street-this-mission', colorVar: '--mc-line-this-mission', width: 5 },
  ];

  // Route start/finish flags reuse RouteBuilder's flag icons (the same ones shown on the Explore minimap), at its
  // rasterized size, planted at the pole base. Scaled by --ui-scale to match the rest of the (unscaled-map) modal UI.
  static #ROUTE_FLAG_SIZE_PX = 27;
  static #START_FLAG_SRC = util.assetPath('images/icons/routebuilder/flag-start.svg');
  static #FINISH_FLAG_SRC = util.assetPath('images/icons/routebuilder/flag-end.svg');

  // The explorer ("flag person") that walks the route start-to-finish, reusing RouteBuilder's explorer icon and its
  // walk duration so the finish celebration mirrors the RouteBuilder preview.
  static #EXPLORER_SRC = util.assetPath('images/icons/project_sidewalk_flag.png');
  static #EXPLORER_SIZE_PX = 40;
  static #EXPLORER_WALK_MS = 2500;
  static #EXPLORER_LINGER_MS = 700; // Pause at the finish before the explorer is removed.
  static #EMPTY_FC = { type: 'FeatureCollection', features: [] };

  // The street that finished the neighborhood: wider than any tier so it reads as a highlight around the line.
  static #FINISHING_STREET = { id: 'mc-street-finishing', colorVar: '--mc-line-finishing', width: 8 };

  /**
   * @param {string} mapContainerId - HTML id of the element that holds the map.
   * @param {string} mapboxApiKey - Mapbox API key.
   * @param {RegionModel} regionModel - Says whether this is a route, which gets flags and direction chevrons.
   * @param {TaskContainer} taskContainer - Whose streets make the route path.
   */
  constructor(mapContainerId, mapboxApiKey, regionModel, taskContainer) {
    this.#regionModel = regionModel;
    this.#taskContainer = taskContainer;
    this.#mapPromise = this.#createMap(mapContainerId, mapboxApiKey);
  }

  /**
   * Creates the Mapbox map centered on the city and resolves once it has loaded.
   * @param {string} containerId - HTML id of the map container.
   * @param {string} mapboxApiKey - Mapbox API key.
   * @returns {Promise} Resolves with the loaded Mapbox map.
   */
  #createMap(containerId, mapboxApiKey) {
    return fetch('/cityMapParams', { headers: { Accept: 'application/json' } })
      .then((response) => response.json())
      .then((data) => {
        mapboxgl.accessToken = mapboxApiKey;
        const map = new mapboxgl.Map({
          container: containerId,
          style: 'mapbox://styles/mapbox/light-v11?optimize=true',
          center: [data.city_center.lng, data.city_center.lat],
          zoom: data.default_zoom,
          minZoom: 10,
          maxZoom: 19,
          maxBounds: [
            [data.southwest_boundary.lng, data.southwest_boundary.lat],
            [data.northeast_boundary.lng, data.northeast_boundary.lat],
          ],
          locale: { 'Map.Title': i18next.t('audit:mission-complete.map-title') },
        });
        map.addControl(new MapboxLanguage({ defaultLanguage: i18next.t('common:mapbox-language-code') }));
        map.addControl(new mapboxgl.NavigationControl({ visualizePitch: true }), 'bottom-right');
        return new Promise((resolve) => {
          if (map.loaded()) resolve(map);
          else map.on('load', () => resolve(map));
        });
      });
  }

  /**
   * Draws the street tiers and mission labels, then frames the just-finished mission's streets.
   * @param {{thisMission: object, previous: object, community: object}} streetTiers - GeoJSON FeatureCollections.
   * @param {GeoJSON.FeatureCollection<GeoJSON.Point>} labelData - The labels placed during the mission.
   * @param {object} [options]
   * @param {GeoJSON.Feature<GeoJSON.LineString>} [options.finishingStreet] - The street whose finish completed the
   *     neighborhood for everyone. Given one, the map frames the whole neighborhood and calls that street out.
   */
  async update(streetTiers, labelData, { finishingStreet } = {}) {
    const map = await this.#mapPromise;
    this.#clearLayers(map);

    const tierData = {
      'mc-street-community': streetTiers.community,
      'mc-street-previous': streetTiers.previous,
      'mc-street-this-mission': streetTiers.thisMission,
    };
    for (const tier of ModalMissionCompleteMap.#STREET_TIERS) {
      const color = getComputedStyle(document.documentElement).getPropertyValue(tier.colorVar).trim();
      map.addSource(tier.id, { type: 'geojson', data: tierData[tier.id] });
      map.addLayer({
        id: tier.id,
        type: 'line',
        source: tier.id,
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-color': color, 'line-width': tier.width, 'line-opacity': 1 },
      });
    }

    if (finishingStreet) this.#drawFinishingStreet(map, finishingStreet);

    // Reuse PSMap's label rendering so the dots match the label map. Mark labels as unvalidated so the default
    // filter shows them, and skip the high-quality filter (no param) since these are the user's own fresh labels.
    const mapData = await addLabelsToMap(map, labelData, {});
    this.#labelLayerNames = Object.values(mapData.layerNames);

    this.#drawRouteFlags(map);
    this.#frameMission(map, streetTiers, Boolean(finishingStreet));
    await this.#drawRouteDirection(map);
  }

  /**
   * Highlights the street that finished the neighborhood and pins a text callout to its midpoint. The callout is a
   * DOM marker rather than a symbol layer so it takes the page's font and tokens, and is read by screen readers.
   * @param {mapboxgl.Map} map - The modal's Mapbox map.
   * @param {GeoJSON.Feature<GeoJSON.LineString>} street - The finishing street.
   */
  #drawFinishingStreet(map, street) {
    const { id, colorVar, width } = ModalMissionCompleteMap.#FINISHING_STREET;
    const color = getComputedStyle(document.documentElement).getPropertyValue(colorVar).trim();
    map.addSource(id, { type: 'geojson', data: street });
    map.addLayer({
      id,
      type: 'line',
      source: id,
      layout: { 'line-join': 'round', 'line-cap': 'round' },
      paint: { 'line-color': color, 'line-width': width, 'line-opacity': 1 },
    });

    const el = document.createElement('div');
    el.className = 'mission-complete__finishing-callout';
    el.textContent = i18next.t('audit:mission-complete.finishing-street-callout');
    const midpoint = /** @type {[number, number]} */ (turf.along(street, turf.length(street) / 2).geometry.coordinates);
    this.#finishingCallout = new mapboxgl.Marker({ element: el, anchor: 'bottom', offset: [0, -8 * util.uiScale()] })
      .setLngLat(midpoint)
      .addTo(map);
  }

  /**
   * Plants start and finish flags at the route's endpoints (routes only), reusing RouteBuilder's flag-start/flag-end
   * icons — the same flags shown on the Explore minimap — so building, walking, and finishing a route read as one
   * experience. Endpoints come from TaskContainer.getRouteEndpoints (the walk-ordered origin/destination); each flag is
   * anchored at its pole base on the point. The flags are decorative reinforcement of the route already drawn as a
   * line, so their images are marked decorative (empty alt) for screen readers.
   * @param {mapboxgl.Map} map - The modal's Mapbox map.
   */
  #drawRouteFlags(map) {
    if (!this.#regionModel.isRoute) return;
    const endpoints = this.#taskContainer.getRouteEndpoints();
    if (!endpoints) return;
    const size = Math.round(ModalMissionCompleteMap.#ROUTE_FLAG_SIZE_PX * util.uiScale());
    const plantFlag = (latLng, src) => {
      const el = document.createElement('img');
      el.src = src;
      el.alt = '';
      el.style.width = `${size}px`;
      this.#flagMarkers.push(new mapboxgl.Marker({ element: el, anchor: 'bottom' })
        .setLngLat([latLng.lng, latLng.lat])
        .addTo(map));
    };
    plantFlag(endpoints.start, ModalMissionCompleteMap.#START_FLAG_SRC);
    plantFlag(endpoints.finish, ModalMissionCompleteMap.#FINISH_FLAG_SRC);
  }

  /**
   * On a user-defined route, draws direction chevrons along the whole route and walks the explorer ("flag person")
   * from start to finish — the same playful arrival RouteBuilder previews when saving a route. No-op off routes, or if
   * the route path has fewer than two points.
   * @param {mapboxgl.Map} map - The modal's Mapbox map.
   */
  async #drawRouteDirection(map) {
    if (!this.#regionModel.isRoute) return;
    const coords = this.#taskContainer.getRoutePathCoordinates();
    if (coords.length < 2) return;
    await this.#ensureRouteIcons(map);

    const scale = util.uiScale();
    // Direction chevrons spaced along the route's walking direction (the LineString is walk-ordered).
    map.addSource('mc-route-path', {
      type: 'geojson',
      data: { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: coords } },
    });
    map.addLayer({
      id: 'mc-route-arrows',
      type: 'symbol',
      source: 'mc-route-path',
      layout: {
        'symbol-placement': 'line',
        'symbol-spacing': 44 * scale,
        'icon-image': 'mc-route-arrow',
        'icon-size': scale,
        'icon-rotation-alignment': 'map',
        'icon-allow-overlap': true,
        'icon-ignore-placement': true,
      },
    });

    // The explorer's point source; the animation feeds it a fresh position each frame.
    map.addSource('mc-route-explorer', { type: 'geojson', data: ModalMissionCompleteMap.#EMPTY_FC });
    map.addLayer({
      id: 'mc-route-explorer',
      type: 'symbol',
      source: 'mc-route-explorer',
      layout: {
        'icon-image': 'mc-route-explorer-icon',
        'icon-anchor': 'bottom',
        'icon-size': scale,
        'icon-allow-overlap': true,
        'icon-ignore-placement': true,
      },
    });

    this.#animateExplorer(map, coords);
  }

  /**
   * Registers the map images the route-direction layers need — the explorer icon (rasterized from its PNG) and a
   * white-on-dark direction chevron drawn on a canvas — once per map. Mapbox refuses a second image under the same
   * name, so a redraw that starts while the first registration is still rasterizing waits on it instead. A failed
   * load is forgotten, so the next draw tries again rather than going without arrows for the rest of the visit.
   * @param {mapboxgl.Map} map - The modal's Mapbox map.
   * @returns {Promise<void>} Resolves once both images are on the map.
   */
  #ensureRouteIcons(map) {
    this.#routeIcons ??= ModalMissionCompleteMap.#rasterizeIcon(
      ModalMissionCompleteMap.#EXPLORER_SRC, ModalMissionCompleteMap.#EXPLORER_SIZE_PX,
    ).then((explorer) => {
      map.addImage('mc-route-explorer-icon', explorer.data, { pixelRatio: explorer.pixelRatio });
      map.addImage('mc-route-arrow', ModalMissionCompleteMap.#buildArrowImage(), { pixelRatio: 2 });
    }, (error) => {
      this.#routeIcons = null;
      throw error;
    });
    return this.#routeIcons;
  }

  /**
   * Walks the explorer along the route from start to finish at a constant speed, then leaves it at the finish for a
   * beat before removing it. Interpolates over cumulative segment distance (not vertex count) so the pace is even
   * regardless of how the streets are subdivided.
   * @param {mapboxgl.Map} map - The modal's Mapbox map.
   * @param {number[][]} coords - The walk-ordered [lng, lat] route path.
   */
  #animateExplorer(map, coords) {
    const source = map.getSource('mc-route-explorer');
    const cumDist = [0];
    for (let i = 1; i < coords.length; i++) {
      cumDist.push(cumDist[i - 1] + turf.distance(turf.point(coords[i - 1]), turf.point(coords[i])));
    }
    const totalDist = cumDist[cumDist.length - 1];
    if (totalDist === 0) return;

    let startTime = null;
    const step = (now) => {
      if (startTime === null) startTime = now;
      const t = Math.min((now - startTime) / ModalMissionCompleteMap.#EXPLORER_WALK_MS, 1);
      const target = t * totalDist;
      let i = 1;
      while (i < cumDist.length - 1 && cumDist[i] < target) i++;
      const segT = (target - cumDist[i - 1]) / (cumDist[i] - cumDist[i - 1] || 1);
      const lng = coords[i - 1][0] + (coords[i][0] - coords[i - 1][0]) * segT;
      const lat = coords[i - 1][1] + (coords[i][1] - coords[i - 1][1]) * segT;
      source.setData({
        type: 'FeatureCollection',
        features: [{ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [lng, lat] } }],
      });
      if (t < 1) {
        this.#explorerRaf = requestAnimationFrame(step);
      } else {
        this.#explorerRaf = null;
        // Linger at the finish, then clear the explorer so the final frame is just the route and its flags.
        this.#explorerLingerTimeout = setTimeout(() => {
          if (map.getSource('mc-route-explorer')) source.setData(ModalMissionCompleteMap.#EMPTY_FC);
        }, ModalMissionCompleteMap.#EXPLORER_LINGER_MS);
      }
    };
    this.#explorerRaf = requestAnimationFrame(step);
  }

  /**
   * Draws a small right-pointing chevron (white fill over a dark casing so it reads on both the light basemap and the
   * route line) for use as the route's direction arrow. A line-placed symbol aligns its rightward axis with the line's
   * reading direction, so a rightward chevron points along the walk. Rendered at 2x for crisp high-DPI display.
   * @returns {ImageData} The chevron pixels, sized for a pixelRatio-2 map image.
   */
  static #buildArrowImage() {
    const ratio = 2;
    const base = 16;
    const size = base * ratio;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    ctx.scale(ratio, ratio);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    const trace = () => {
      ctx.beginPath();
      ctx.moveTo(5.5, 3.5);
      ctx.lineTo(10.5, 8);
      ctx.lineTo(5.5, 12.5);
    };
    trace();
    ctx.strokeStyle = 'rgba(36, 36, 36, 0.85)'; // --color-neutral-900 casing.
    ctx.lineWidth = 4;
    ctx.stroke();
    trace();
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 2;
    ctx.stroke();
    return ctx.getImageData(0, 0, size, size);
  }

  /**
   * Rasterizes an icon file into pixel data for map.addImage (Mapbox's loadImage can't decode SVGs). Rendered at 2x,
   * preserving aspect ratio.
   * @param {string} url - Same-origin image url (SVG or raster).
   * @param {number} heightPx - Displayed height in CSS pixels; width follows the image's aspect ratio.
   * @returns {Promise<{data: ImageData, pixelRatio: number}>}
   */
  static async #rasterizeIcon(url, heightPx) {
    const img = new Image();
    img.src = url;
    await img.decode();
    const h = heightPx * 2;
    const w = Math.round((img.naturalWidth / img.naturalHeight) * h);
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0, w, h);
    return { data: ctx.getImageData(0, 0, w, h), pixelRatio: 2 };
  }

  /** Resizes the map to its container, needed because the map is created while the modal is hidden. */
  resize() {
    this.#mapPromise.then((map) => map.resize());
  }

  /** Removes the street and label layers/sources from a previous mission so they can be re-added. */
  #clearLayers(map) {
    const layerIds = ModalMissionCompleteMap.#STREET_TIERS.map((tier) => tier.id)
      .concat(ModalMissionCompleteMap.#FINISHING_STREET.id, this.#labelLayerNames);
    for (const layerId of layerIds) {
      if (map.getLayer(layerId)) map.removeLayer(layerId);
      if (map.getSource(layerId)) map.removeSource(layerId);
    }
    this.#labelLayerNames = [];
    for (const marker of this.#flagMarkers) marker.remove();
    this.#flagMarkers = [];
    this.#finishingCallout?.remove();
    this.#finishingCallout = null;

    // Stop any in-flight explorer walk and drop the route-direction layers/sources so update() can re-add them.
    if (this.#explorerRaf !== null) {
      cancelAnimationFrame(this.#explorerRaf);
      this.#explorerRaf = null;
    }
    if (this.#explorerLingerTimeout !== null) {
      clearTimeout(this.#explorerLingerTimeout);
      this.#explorerLingerTimeout = null;
    }
    for (const id of ['mc-route-arrows', 'mc-route-explorer']) {
      if (map.getLayer(id)) map.removeLayer(id);
    }
    for (const id of ['mc-route-path', 'mc-route-explorer']) {
      if (map.getSource(id)) map.removeSource(id);
    }
  }

  /**
   * Fits the map to the streets from the just-finished mission, leaving room for the overlay cards. Falls back to all
   * worked streets if the mission tier is somehow empty, or when the whole neighborhood is what is being shown.
   * @param {mapboxgl.Map} map - The modal's Mapbox map.
   * @param {{thisMission: any, previous: any, community: any}} streetTiers - GeoJSON FeatureCollections.
   * @param {boolean} wholeNeighborhood - Frame every explored street rather than just this mission's.
   */
  #frameMission(map, streetTiers, wholeNeighborhood) {
    const everyStreet = [
      ...streetTiers.thisMission.features, ...streetTiers.previous.features, ...streetTiers.community.features,
    ];
    const target = streetTiers.thisMission.features.length && !wholeNeighborhood
      ? streetTiers.thisMission
      : { type: 'FeatureCollection', features: everyStreet };
    if (!target.features.length) return;

    const scale = util.uiScale();
    // The finishing street's callout is centered on it, so a street at the edge needs half a callout more room to
    // keep the text clear of the cards.
    const side = (wholeNeighborhood ? 270 : 210) * scale;
    map.fitBounds(turf.bbox(target), {
      padding: { top: 60 * scale, bottom: 30 * scale, left: side, right: side },
      animate: false,
    });
  }
}
