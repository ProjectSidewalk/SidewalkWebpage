/**
 * Address/place search for the public LabelMap (issue #4370).
 *
 * Mounts a Mapbox Search JS `MapboxSearchBox` at the top of the map's left filter sidebar and
 * hard-limits suggestions to the deployment city's actual extent, so this stays a within-city finder
 * (hospitals, schools, libraries, ...) rather than a general-purpose geocoder. Selecting a result flies
 * the map to the place and drops a Project Sidewalk pin; hovering, focusing or activating the pin opens an
 * invitation whose button opens the Explore tool at that exact spot (#4451). The search box's own ✕, and Escape,
 * take the place back off the map again (#5321). Mirrors the setup in
 * `routeBuilder.js` (`#setUpSearchBox`), except the control is mounted inside the sidebar (per #4370)
 * rather than added as a floating control.
 */

import { MapboxSearchBox } from '@mapbox/search-js-web';
import maplibregl from './common/maplibregl.js';
import i18next from 'i18next';
import { util } from './common/utilities.js';

// Fraction of the region's own span to pad the search bbox by on each edge, so places just outside the audited
// footprint (e.g. a hospital across a boundary road) still surface, without opening the search up to the surrounding
// metro. A small buffer — the DB config pan-bounds are far too loose to use here (e.g. Seattle's spans ~300 km).
const CITY_BBOX_BUFFER_FRACTION = 0.1;

/**
 * Compute a slightly-buffered bounding box of a GeoJSON FeatureCollection (or single Feature).
 *
 * @param {Record<string, any>} geojson - GeoJSON FeatureCollection or Feature with Polygon/MultiPolygon geometry.
 * @returns {[[number, number], [number, number]]|null} bbox as [[minLng, minLat], [maxLng, maxLat]] (Mapbox
 *   LngLatBounds order), padded by CITY_BBOX_BUFFER_FRACTION per edge, or null if no coordinates found.
 */
function cityBoundingBox(geojson) {
  let minLng = Infinity;
  let minLat = Infinity;
  let maxLng = -Infinity;
  let maxLat = -Infinity;

  const visit = (coords) => {
    if (typeof coords[0] === 'number') {
      const [lng, lat] = coords;
      if (lng < minLng) minLng = lng;
      if (lat < minLat) minLat = lat;
      if (lng > maxLng) maxLng = lng;
      if (lat > maxLat) maxLat = lat;
    } else {
      coords.forEach(visit);
    }
  };
  const features = geojson.features || (geojson.geometry ? [geojson] : []);
  for (const feature of features) {
    if (feature.geometry && feature.geometry.coordinates) visit(feature.geometry.coordinates);
  }
  if (minLng === Infinity) return null;
  const padLng = (maxLng - minLng) * CITY_BBOX_BUFFER_FRACTION;
  const padLat = (maxLat - minLat) * CITY_BBOX_BUFFER_FRACTION;
  return [[minLng - padLng, minLat - padLat], [maxLng + padLng, maxLat + padLat]];
}

// Layer id the region polygons are rendered under. Must match REGION_LAYER_NAME in
// `frontend/js/ps-map/addRegionsToMap.js`, which owns the layer and attaches the backend's completion figures to
// each feature.
const REGION_LAYER_ID = 'region-polygons';

/**
 * Find the region the given point falls in, reading the polygon the map already renders.
 *
 * Queried from the rendered layer rather than re-fetched so the completion figure shown here is by construction the
 * same one the choropleth is displaying underneath the pin.
 *
 * @param {maplibregl.Map} map - The LabelMap.
 * @param {number} lat - Latitude of the point.
 * @param {number} lng - Longitude of the point.
 * @returns {{name: string, exploredPercent: number, needsExploring: boolean}|null} Region name, the whole percent
 *          explored and whether streets are left, both as the backend reports them (`/regions/completionRates`), or
 *          null if the point isn't inside a rendered region (outside the deployment, or the layer hasn't loaded).
 */
function regionAt(map, lat, lng) {
  if (!map.getLayer(REGION_LAYER_ID)) return null;
  const hits = map.queryRenderedFeatures(map.project([lng, lat]), { layers: [REGION_LAYER_ID] });
  const props = hits?.[0]?.properties;
  if (!props) return null;
  return {
    name: props.name, exploredPercent: props.explored_percent, needsExploring: props.needs_exploring === true,
  };
}

/**
 * Extract just the street address from a search result.
 *
 * The search is already scoped to a single city, so city, state, postcode and country are all things the reader
 * already knows — only the street line adds anything. Prefers the structured `context.address` the Search Box API
 * returns, falling back to the first segment of the formatted address.
 *
 * @param {Record<string, any>} props - Properties of the retrieved search feature.
 * @returns {string} Street address (e.g. "100 Elizabeth Ave"), or '' if the result carries none.
 */
export function streetAddress(props) {
  const structured = props?.context?.address?.name || props?.address;
  if (structured) return structured;
  const formatted = props?.full_address || '';
  return formatted.split(',')[0].trim();
}

/**
 * Build the "explore here" popup body.
 *
 * @param {maplibregl.Map} map - The LabelMap, for looking up the surrounding region.
 * @param {number} lat - Latitude the Explore session should open at.
 * @param {number} lng - Longitude the Explore session should open at.
 * @param {string} placeName - Name of the searched place, or '' when the result carried none.
 * @param {string} address - Street address of the place, or '' when it would just repeat the name.
 * @param {string} exploreHref - URL the "explore here" button opens.
 * @returns {HTMLElement} The popup content element.
 */
export function buildExploreHereContent(map, lat, lng, placeName, address, exploreHref) {
  const wrapper = document.createElement('div');
  wrapper.className = 'explore-here';

  const region = regionAt(map, lat, lng);
  // Only pitch an incomplete region — telling someone a finished area is "100% explored" reads as "nothing to
  // do here", the opposite of the invitation this popup is making.
  // "Incomplete" and the percent are the backend's (#6150), so this can never pitch a region as "100% explored".
  const showProgress = Boolean(region?.needsExploring) && Number.isFinite(region.exploredPercent);
  const percent = showProgress ? Number(region.exploredPercent) : 0;

  // Only trusted markup goes through innerHTML. The place, address, and region strings come from outside this codebase
  // (Mapbox search results are built on user-editable OSM data), so they are set via textContent below — interpolating
  // them here would make this a DOM-XSS sink. In the href, encodeURIComponent covers URL and attribute metacharacters.
  wrapper.innerHTML = `
    ${placeName ? '<p class="explore-here__place"></p>' : ''}
    ${address ? '<p class="explore-here__address"></p>' : ''}
    ${showProgress
      ? `
      <p class="explore-here__context">
        <span class="explore-here__region"></span>
        <span class="explore-here__percent">${i18next.t('labelmap:explore-here-percent',
          { percent, interpolation: { escapeValue: true } })}</span>
      </p>
      <div class="explore-here__track"><div class="explore-here__fill" style="width:${percent}%"></div></div>`
      : ''}
    <a class="explore-here-button button button--primary button--small" href="${util.escapeHTML(exploreHref)}">
      ${i18next.t('labelmap:explore-here')}
    </a>`;
  if (placeName) wrapper.querySelector('.explore-here__place').textContent = placeName;
  if (address) wrapper.querySelector('.explore-here__address').textContent = address;
  if (showProgress) wrapper.querySelector('.explore-here__region').textContent = region.name;

  wrapper.querySelector('.explore-here-button').addEventListener('click', () => {
    if (typeof window.logWebpageActivity === 'function') {
      window.logWebpageActivity(`Click_module=ExploreSidewalksHere_lat=${lat}_lng=${lng}`);
    }
  });
  return wrapper;
}

/**
 * Initialize the LabelMap address search box.
 *
 * @param {maplibregl.Map} map - The map created by createPSMap.
 * @param {string} mapboxApiKey - Mapbox access token: the search is Mapbox's, though the map is not (#6164).
 * @returns {{clear: () => boolean}|null} Handle whose `clear()` takes the searched place back off the
 *          map (true if there was one), or null if the page has no sidebar container for it.
 */
export function initLabelMapLocationSearch(map, mapboxApiKey) {
  const container = document.getElementById('labelmap-search-box');
  if (!container) return null;

  const searchBox = new MapboxSearchBox();
  searchBox.accessToken = mapboxApiKey;
  searchBox.options = { language: i18next.t('common:mapbox-language-code') };
  searchBox.placeholder = i18next.t('labelmap:search-placeholder');

  // Let the component fly the map to the selected result, but draw our own marker: the stock Mapbox pin is generic,
  // and the component keeps no reference to it, so a custom element is also what makes hover/focus interaction
  // possible at all.
  searchBox.marker = false;

  // onAdd(map) binds the map (enabling the auto-flyTo and a map-center proximity bias) and returns the
  // control's DOM element, which we place inside the sidebar instead of handing to map.addControl(). The component
  // is written for a Mapbox map, but all it asks of one (flyTo, cameraForBounds, the center and zoom, moveend) a
  // MapLibre map answers the same way.
  const searchBoxElement = searchBox.onAdd(/** @type {any} */ (map));
  container.appendChild(searchBoxElement);
  const searchInput = searchBoxElement.querySelector('input[role="combobox"]');
  // Seed the aria-expanded that Search JS itself only writes once its result list has opened (#5087).
  searchInput?.setAttribute('aria-expanded', 'false');

  // On selecting a result, drop a pin the user can hover/focus to open the "explore here" invitation (#4451). The
  // popup is deliberately NOT opened on selection: someone searching an address on the LabelMap is there to look at
  // the labels around it, and a popup sitting open covers exactly what they came to see.
  let searchMarker = null;
  let searchPinEl = null;
  let exploreHerePopup = null;
  // Cleared for the one moment hidePopup hands focus back to the pin, whose focus handler would otherwise reopen the
  // popup that was just closed.
  let openPopupOnPinFocus = true;

  const hidePopup = () => {
    if (!exploreHerePopup) return;
    const hadFocus = exploreHerePopup.getElement()?.contains(document.activeElement);
    exploreHerePopup.remove();
    exploreHerePopup = null;
    // Focus that was on the popup's button would otherwise drop to <body>; the pin is where it came from.
    if (hadFocus && searchPinEl) {
      openPopupOnPinFocus = false;
      searchPinEl.focus();
      openPopupOnPinFocus = true;
    }
  };

  /**
   * Take the searched place back off the map: its pin, the invitation popup, and the search text.
   *
   * The one undo path for a selection — the search box's own ✕, Escape, and AccessScore's "Reset everything" all
   * come through here, as the place card in #5311 will — so no caller can unwind half of the state and leave a pin
   * with no owner.
   *
   * @param {string} trigger - Activity-log prefix naming how the clear was asked for ('Click', 'KeyboardShortcut').
   * @returns {boolean} True if a place was showing and is now cleared; false if there was nothing to clear.
   */
  const clearSelection = (trigger) => {
    if (!searchMarker) return false;
    // Read before the teardown: focus sitting on something about to be removed (the pin, the popup's button) would
    // fall to <body> and lose a keyboard user their place, so below it is handed back to the search field.
    const active = document.activeElement;
    const focusWasOnSelection = active === searchPinEl || !!exploreHerePopup?.getElement()?.contains(active);
    hidePopup();
    searchMarker.remove();
    searchMarker = null;
    searchPinEl = null;
    if (focusWasOnSelection) searchInput?.focus();
    // Empty the input too, so the box can't keep naming a place that is no longer on the map. The camera is
    // deliberately left where the search flew it: the user asked to go there and only asked to put the pin away.
    searchBox.value = '';
    if (typeof window.logWebpageActivity === 'function') {
      window.logWebpageActivity(`${trigger}_module=ClearSearchResult`);
    }
    return true;
  };

  // Search JS fires `clear` when its own ✕ is pressed. That ✕ is the pointer route to undoing a search: dropping
  // the pin with it keeps the box and the map from disagreeing about whether a place is selected.
  searchBox.addEventListener('clear', () => clearSelection('Click'));

  // Escape takes one step at a time: it closes an open invitation popup first, so a keyboard user previewing it can
  // back out without also losing the pin they are standing on, and only a second Escape clears the place itself.
  // Bound once for the page — registering this inside the `retrieve` handler would add another listener per search.
  //
  // Closing the popup is unscoped, as it has always been: it belongs to the pin and to nothing else on the page, so
  // Escape from anywhere is unambiguous. CLEARING is scoped to the search's own controls, because Escape is the
  // dismiss key for half the page — the AccessScore cluster sheet, a label card, a map popup, the suggestion list
  // — and an unscoped clear would silently take the pin away every time one of those was dismissed. An open modal
  // owns Escape outright, popup included, since that Escape is aimed at the dialog.
  //
  // Registered in the capture phase so it runs BEFORE Search JS's own input handler. With the suggestion list open,
  // Escape means "close the list": Search JS does that without stopping propagation, and by the time a bubbling
  // listener ran, `aria-expanded` would already read false, so the list-dismissing Escape would also clear the pin
  // and erase the query the user was typing.
  document.addEventListener('keydown', (evt) => {
    if (evt.key !== 'Escape') return;
    if (document.querySelector('dialog[open]')) return;
    if (searchInput?.getAttribute('aria-expanded') === 'true') return;
    if (exploreHerePopup) {
      hidePopup();
      return;
    }
    const focused = document.activeElement;
    const inSearchControls = focused && (searchBoxElement.contains(focused) || focused === searchPinEl);
    if (inSearchControls) clearSelection('KeyboardShortcut');
  }, true);

  searchBox.addEventListener('retrieve', (e) => {
    const feature = e.detail?.features?.[0];
    if (!feature) return;
    const [lng, lat] = feature.geometry.coordinates;
    const props = /** @type {Record<string, any>} */ (feature.properties || {});
    // No fallback for a missing name: `place_formatted` is a locality line ("Teaneck, NJ 07666, United States"), and
    // presenting that as the place's *name* — here and in the Explore greeting the name feeds — reads as broken.
    const placeName = props.name || '';
    // For a POI the name is the place ("Teaneck High School") and the street address adds something. For a plain
    // address search the name already IS the street address, so showing it twice would just look broken.
    const street = streetAddress(props);
    const address = street && street !== placeName ? street : '';
    // Carry the place name across so Explore can greet the user with where they landed rather than a generic message.
    const exploreHref = `/explore?lat=${lat}&lng=${lng}${
      placeName ? `&placeName=${encodeURIComponent(placeName)}` : ''}`;

    // Null the reference, not just the popup: `showPopup` treats a non-null `exploreHerePopup` as "already open", so
    // leaving a removed popup here would make every later hover a no-op.
    if (exploreHerePopup) {
      exploreHerePopup.remove();
      exploreHerePopup = null;
    }
    if (searchMarker) searchMarker.remove();

    // The pin is a button so it is reachable and operable by keyboard: hover-only content fails WCAG 2.1 AA (1.4.13),
    // so the hover preview is mirrored on focus, and activating the pin hands focus into the popup (see the click
    // handler). Named for the place, not the action: the pin itself only opens the invitation.
    const pinEl = document.createElement('button');
    pinEl.type = 'button';
    pinEl.className = 'ps-search-pin';
    pinEl.setAttribute('aria-label', placeName || address || i18next.t('labelmap:search-pin'));
    // Drawn as one SVG rather than a badge plus a CSS tail: MapLibre puts its own `.maplibregl-marker` class (with
    // `position: absolute`) on this very element, so any tail positioned against it is at the mercy of which rule
    // wins. Baking the point into the path makes the geometry independent of the marker's own styling.
    pinEl.innerHTML = `
      <svg class="ps-search-pin__svg" viewBox="0 0 38 48" width="38" height="48" aria-hidden="true" focusable="false">
        <path class="ps-search-pin__body"
              d="M19 47 C19 47 4 31 4 19 A15 15 0 1 1 34 19 C34 31 19 47 19 47 Z"/>
        <circle class="ps-search-pin__face" cx="19" cy="19" r="12.5"/>
        <image href="${util.assetPath('images/logos/ProjectSidewalkLogo_NoText_WheelchairCircleCentered_100x100.png')}"
               x="8" y="8" width="22" height="22"/>
      </svg>`;

    searchMarker = new maplibregl.Marker({ element: pinEl, anchor: 'bottom' }).setLngLat([lng, lat]).addTo(map);
    searchPinEl = pinEl;

    const showPopup = () => {
      if (exploreHerePopup) return;
      exploreHerePopup = new maplibregl.Popup({
        offset: 46,
        closeOnClick: false,
        closeButton: false,
        focusAfterOpen: false,
        className: 'ps-explore-here-popup',
      })
        .setDOMContent(buildExploreHereContent(map, lat, lng, placeName, address, exploreHref))
        .setLngLat([lng, lat])
        .addTo(map);
      const popupEl = exploreHerePopup.getElement();
      popupEl.addEventListener('mouseleave', hidePopupWhenLeft);
      popupEl.querySelector('.explore-here-button').addEventListener('blur', hidePopupWhenLeft);
    };
    // Close the invitation only once neither the pointer nor keyboard focus is on the pin or in the popup, and only
    // after a beat: the pointer leaving the pin is usually on its way *into* the popup (WCAG 1.4.13 requires hover
    // content stay reachable that way), and a click on the popup's button blurs whatever was focused before it
    // lands, so an immediate close would pull the button out from under the very click aimed at it.
    const hidePopupWhenLeft = () => {
      setTimeout(() => {
        const el = exploreHerePopup?.getElement();
        if (!el) return;
        const active = document.activeElement;
        const engaged = el.matches(':hover') || pinEl.matches(':hover') || el.contains(active) || active === pinEl;
        if (!engaged) hidePopup();
      }, 120);
    };
    pinEl.addEventListener('mouseenter', showPopup);
    pinEl.addEventListener('focus', () => {
      if (openPopupOnPinFocus) showPopup();
    });
    pinEl.addEventListener('blur', hidePopupWhenLeft);
    pinEl.addEventListener('mouseleave', hidePopupWhenLeft);
    // Activating the pin opens the invitation and hands focus to its button, so the button is the one thing that
    // starts an Explore session — a pin that navigated on its own gave no hint that a click would leave the page. The
    // focus hand-off is what keeps the button reachable by keyboard: Tabbing from the pin toward the popup blurs the
    // pin, and a popup that closed on that blur could never receive focus (WCAG 2.1.1).
    pinEl.addEventListener('click', () => {
      showPopup();
      exploreHerePopup.getElement().querySelector('.explore-here-button').focus();
      if (typeof window.logWebpageActivity === 'function') {
        window.logWebpageActivity(`Click_module=SearchPin_lat=${lat}_lng=${lng}`);
      }
    });
  });

  // Hard-limit suggestions to the deployment city's actual footprint (the bounding box of its
  // regions), NOT the map's deliberately-generous pan-bounds (which can span a whole metro area).
  // Merge onto the existing options so we don't clobber a proximity the map binding may have added.
  fetch('/regions')
    .then((response) => response.json())
    .then((geojson) => {
      const bbox = cityBoundingBox(geojson);
      if (bbox) searchBox.options = { ...searchBox.options, bbox };
    })
    .catch(() => { /* If the city extent can't be loaded, leave the search unbounded. */ });

  return { clear: () => clearSelection('Click') };
}
