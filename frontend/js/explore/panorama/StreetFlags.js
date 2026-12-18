/**
 * The mission's start and finish flags, standing in the street on the pano (#6212): the same swallowtail flags the
 * minimap plants, drawn where their spot on the ground falls in the current view, so the user can see where the
 * mission is taking them without looking down at the map.
 *
 * The pano viewer is a third-party photo sphere with no 3D scene to add to, so each flag is an SVG overlay projected
 * from its lat/lng on every view change, the way PanoMarker places label markers. Its foot sits where the ground point
 * projects (a camera a fixed height above the road looking down at it), and it scales with 1/distance so it grows as
 * the user walks toward it. Buildings can't hide it: the photo has no depth.
 *
 * MinimapMissionProgress is the one source of where the flags are; it forwards every placement here.
 */

import * as turf from '@turf/turf';
import i18next from 'i18next';
import { util } from '../../common/utilities.js';
import '../../common/pano-viewer/panoUtilities.js';
/** @typedef {import('./PanoManager.js').PanoManager} PanoManager */

/**
 * Where a flag lands on screen.
 * @typedef {{x: number, y: number, heightPx: number, distanceM: number}} FlagPlacement
 */

/** @typedef {'start'|'finish'} FlagKind */

export class StreetFlags {
  // Rendering heuristics, not domain values. Imagery cameras ride roughly 2–3 m up (a car roof, a backpack), and the
  // ground point's pitch below the horizon follows from that height. The flag is drawn taller than a real one would be
  // so it still reads from half a block away.
  static CAMERA_HEIGHT_M = 2.5;
  static FLAG_HEIGHT_M = 3;
  // Under this the user is standing on the flag and it would only fill the bottom of the view; past the far limit it
  // would be a speck on the horizon.
  static MIN_DISTANCE_M = 2;
  static MAX_DISTANCE_M = 250;
  // Screen clamps at --ui-scale 1, so a far flag stays a recognizable flag and a near one doesn't cover the street.
  static MIN_HEIGHT_PX = 28;
  static MAX_HEIGHT_PX = 220;

  #layer;
  #panoManager;
  #viewerSource;

  // Read when the layer resizes rather than per draw, which runs on every frame of a drag and would force a style
  // recalculation each time.
  #uiScale = 1;

  /** @type {Record<FlagKind, ?{lat: number, lng: number}>} */
  #positions = { start: null, finish: null };

  /** @type {Record<FlagKind, ?HTMLElement>} */
  #elements = { start: null, finish: null };

  /**
   * @param {HTMLElement} layer - The overlay over the pano the flags are drawn in; it is the pano's size.
   * @param {PanoManager} panoManager - Where the user stands and looks.
   * @param {string} viewerSource - The imagery's PanoViewer.SOURCE, since only GSV clamps its vertical field (#5083).
   */
  constructor(layer, panoManager, viewerSource) {
    this.#layer = layer;
    this.#panoManager = panoManager;
    this.#viewerSource = viewerSource;
    // The view-change listener also fires right after each pano change, so one covers walking and turning. The
    // ResizeObserver catches immersive mode and window resizes, which change the pano's box without a view change.
    panoManager.onPovChanged(() => this.draw());
    // Guarded like Onboarding's: the jsdom unit suite has no ResizeObserver, and the flags only lose resize tracking.
    if (window.ResizeObserver) {
      new ResizeObserver(() => {
        this.#uiScale = parseFloat(getComputedStyle(layer).getPropertyValue('--ui-scale')) || 1;
        this.draw();
      }).observe(layer);
    }
  }

  /**
   * Plants, moves, or removes one flag.
   * @param {FlagKind} kind - Which flag.
   * @param {?{lat: number, lng: number}} latLng - Its spot on the ground, or null to remove it.
   */
  setFlag(kind, latLng) {
    this.#positions[kind] = latLng ? { lat: latLng.lat, lng: latLng.lng } : null;
    this.draw();
  }

  /** Redraws both flags for the current pano, view and layer size. */
  draw() {
    if (!this.#panoManager.panoViewer) return;
    const here = this.#panoManager.getPosition();
    const pov = this.#panoManager.getPov();
    const width = this.#layer.offsetWidth;
    const height = this.#layer.offsetHeight;
    if (!here || !pov || !width || !height) return;
    const hFov = util.pano.renderedHFov(pov.zoom, width / height, this.#viewerSource);

    for (const kind of /** @type {FlagKind[]} */ (['start', 'finish'])) {
      const target = this.#positions[kind];
      const placement = target ? StreetFlags.place(here, target, pov, width, height, hFov, this.#uiScale) : null;
      this.#render(kind, placement);
    }
  }

  /**
   * Where a flag standing on the ground at `target` appears to a camera at `here`, and how tall it is drawn.
   *
   * @example
   * // A flag 20 m due north, looking north, level, in a 720x480 view at a 90° fov: centered, below the horizon.
   * StreetFlags.place({lat: 47.6, lng: -122.3}, {lat: 47.60018, lng: -122.3}, {heading: 0, pitch: 0, zoom: 1},
   *   720, 480, 90, 1);
   *
   * @param {{lat: number, lng: number}} here - The camera's position.
   * @param {{lat: number, lng: number}} target - The flag's spot on the ground.
   * @param {{heading: number, pitch: number, zoom: number}} pov - Where the camera looks.
   * @param {number} width - The view's width in px.
   * @param {number} height - The view's height in px.
   * @param {number} hFov - The view's rendered horizontal field of view, in degrees.
   * @param {number} uiScale - The page's --ui-scale, which the px clamps follow.
   * @returns {?FlagPlacement} Null when the flag is too near, too far, or out of view.
   */
  static place(here, target, pov, width, height, hFov, uiScale) {
    const from = [here.lng, here.lat];
    const to = [target.lng, target.lat];
    const distanceM = turf.distance(from, to, { units: 'meters' });
    if (distanceM < StreetFlags.MIN_DISTANCE_M || distanceM > StreetFlags.MAX_DISTANCE_M) return null;

    const heading = (turf.bearing(from, to) + 360) % 360;
    const pitch = -Math.atan(StreetFlags.CAMERA_HEIGHT_M / distanceM) * 180 / Math.PI;
    const focalPx = (width / 2) / Math.tan((hFov * Math.PI / 180) / 2);
    const heightPx = Math.min(StreetFlags.MAX_HEIGHT_PX * uiScale,
      Math.max(StreetFlags.MIN_HEIGHT_PX * uiScale, focalPx * StreetFlags.FLAG_HEIGHT_M / distanceM));
    // The margin lets the flag's pole and cloth stay drawn while its foot is just past the view's edge.
    const coords = util.pano.centeredPovToCanvasCoord({ heading, pitch }, pov, width, height, heightPx, hFov);
    if (!coords) return null;
    return { x: coords.x, y: coords.y, heightPx, distanceM };
  }

  /**
   * Shows, moves, or hides one flag's element, creating it on first use.
   * @param {FlagKind} kind - Which flag.
   * @param {?FlagPlacement} placement - Where it goes, or null to hide it.
   */
  #render(kind, placement) {
    let el = this.#elements[kind];
    if (!placement) {
      if (el) el.hidden = true;
      return;
    }
    if (!el) {
      el = StreetFlags.#createElement(kind);
      this.#layer.appendChild(el);
      this.#elements[kind] = el;
    }
    el.hidden = false;
    el.style.setProperty('--street-flag-height', `${placement.heightPx}px`);
    // Anchored at the pole's foot (CSS translates by -50%/-100%), so the flag stands on its spot.
    el.style.left = `${placement.x}px`;
    el.style.top = `${placement.y}px`;
    // Nearer flags draw over farther ones.
    el.style.zIndex = String(Math.round(StreetFlags.MAX_DISTANCE_M - placement.distanceM));
    el.querySelector('.street-flag-distance').textContent
      = i18next.t('audit:right-ui.minimap.street-flag-distance', { meters: Math.round(placement.distanceM) });
  }

  /**
   * One flag: a pole with a swallowtail cloth, the minimap icon's shape, under a distance pill.
   * @param {FlagKind} kind - Which flag, which sets its color.
   * @returns {HTMLElement}
   */
  static #createElement(kind) {
    const el = document.createElement('div');
    el.className = `street-flag street-flag--${kind}`;
    // Decorative: the minimap flags and the mission progress bar already say where the mission goes and how far is
    // left, and the overlay is click-through so labeling under it works.
    el.setAttribute('aria-hidden', 'true');
    // The pill goes above the flag: the element is anchored by its bottom edge, which has to be the pole's foot.
    el.innerHTML = `
      <span class="street-flag-distance"></span>
      <svg class="street-flag-svg" viewBox="0 0 24 40" preserveAspectRatio="xMidYMax meet">
        <g class="street-flag-cloth">
          <path class="street-flag-cloth-casing" d="M12 3h10l-2.6 4 2.6 4H12z"/>
          <path class="street-flag-cloth-fill" d="M12 3h10l-2.6 4 2.6 4H12z"/>
        </g>
        <path class="street-flag-pole-casing" d="M12 40V3"/>
        <path class="street-flag-pole" d="M12 40V3"/>
        <ellipse class="street-flag-shadow" cx="12" cy="40" rx="5" ry="1.2"/>
      </svg>`;
    return el;
  }
}
