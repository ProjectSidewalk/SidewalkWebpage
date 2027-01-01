/**
 * Mapillary implementation of the panorama viewer.
 * Docs: https://mapillary.github.io/mapillary-js/api/classes/viewer.Viewer
 */

import * as turf from '@turf/turf';
import { createMapillaryChunkedDataProvider } from './MapillaryChunkedDataProvider.js';
import { NoImageryError } from './NoImageryError.js';
import { PanoData } from './PanoData.js';
import { PanoLoadTimeoutError } from './PanoLoadTimeoutError.js';
import { PanoViewer } from './PanoViewer.js';
import { util } from '../utilities.js';
import './panoUtilities.js';
import '../utilitiesMath.js';

/** The SDK from sdk/mapillary.js, once preloadLibrary() has fetched it. */
let sdk;

export class MapillaryViewer extends PanoViewer {
  /** The `pano_data.source` value, so code outside the viewer can name this source without holding the class. */
  static SOURCE = 'mapillary';
  /** The class the provider's library puts on the canvas it draws into. */
  static CANVAS_CLASS = 'mapillary-canvas';

  /** See PanoViewer.PAINTS_DURING_LOAD. The SDK draws the new image at the old heading before moveTo() resolves. */
  static PAINTS_DURING_LOAD = true;

  /**
   * How long setPano() waits for the SDK to move to a pano before giving up on it, in ms. Covers the move alone: the
   * linked-pano wait after it has its own, shorter budget, since a pano with no links is still a usable pano.
   * @type {number}
   */
  static PANO_LOAD_TIMEOUT_MS = 12000;

  /**
   * How long to wait for the SDK to report a new pano's linked panos before carrying on without them, in ms. Links
   * only feed navigation arrows and minimap crumbs, so waiting longer would hold up a pano the user can already use.
   * @type {number}
   */
  static SPATIAL_EDGES_TIMEOUT_MS = 4000;

  /**
   * Budget for the Graph API existence check that classifies a failed load, in ms. It runs after a load has already
   * failed, often on a network that is the reason why, so it gets a short leash; running out means "unknown". It is
   * added to every failed load the validator waits through, which is why it is a fraction of the load deadline.
   * @type {number}
   */
  static EXISTS_CHECK_TIMEOUT_MS = 3000;

  // The vertical fov Mapillary can actually render a spherical image at: it renders fov = 2·atan(2^−zoom) and
  // clamps zoom to [0, 3], giving [14.25°, 90°]. Requests outside that are silently clamped by the SDK (#4852).
  // Plain Math rather than util.math.toDegrees: these evaluate at bundle load, and util ships in a separate
  // bundle with no guaranteed ordering against this one.
  static #MIN_VERTICAL_FOV = 2 * Math.atan(1 / 8) * 180 / Math.PI;
  static #MAX_VERTICAL_FOV = 90;

  constructor() {
    super();
    this.viewer = undefined;
    this.currImage = undefined;
    this.currPanoData = undefined;

    // The following three are recorded as they update so that we can have synchronous getPov() function.
    this.currCameraHeading = undefined;
    this.currCenter = undefined;
    this.currVerticalFov = undefined;

    // The render camera's width:height ratio, cached from the same subscription as currVerticalFov. It is what
    // Mapillary actually renders with, so preferring it over a DOM measurement keeps getPov() (called per pan
    // frame) free of layout reads; _viewportAspect() is the fallback until the first render tick (#4852).
    this.currAspect = undefined;

    // Used to differentiate between pano changing from Mapillary's nav arrows vs calling setPano/setLocation.
    this.changingPanoOurselves = undefined;
    // Counts setPano() calls, so that only the newest one clears changingPanoOurselves or announces itself to the
    // pano_changed listeners (#5480). The SDK cancels a move that a newer one supersedes, and the older call finishing
    // first must not hand the newer pano's 'image' event to updateImageData as though the user had navigated there.
    this.setPanoSeq = 0;

    // A function to update image metadata after a pano change; only used if move happens thru Mapillary nav arrows.
    this.updateImageData = undefined;

    // Whether a load waits for the SDK's linked-pano graph before resolving. Only Explore's navigation reads the
    // links, and the graph request can lag the image by seconds, so callers that only show a pano (Validate, the
    // label popup) opt out through the `linkedPanos` pano option and get the pano the moment it is drawn.
    this.wantsLinkedPanos = true;

    // Prefetched image search results, keyed by location. Each entry is { centerPoint, promise: Promise<Array> }.
    // Call prefetchLocation() to populate, clearPrefetchCache() to reset between streets.
    this.prefetchedSearches = [];
  }

  /**
   * See PanoViewer.preloadLibrary(); the chunk is sdk/mapillary.js.
   * @returns {Promise<void>}
   */
  static async preloadLibrary() {
    sdk ??= await util.importOrReload(() => import('./sdk/mapillary.js'));
  }

  /**
   * See PanoViewer.initialize().
   * @param {HTMLElement} canvasElem
   * @param {Record<string, any>} panoOptions - The SDK's options, plus ours: `defaultNavigation` (the SDK's own
   *   arrows), `preloadNeighbors`, `linkedPanos` (see wantsLinkedPanos) and `instantTransitions`, which jumps between
   *   panos instead of animating the move, for pages where every move is to an unrelated pano.
   * @returns {Promise<void>}
   */
  async initialize(canvasElem, panoOptions) {
    await MapillaryViewer.preloadLibrary();
    // TODO Need to define a set of options and then find a nice way to map them onto viewer-specific configs.
    const { defaultNavigation } = panoOptions;
    const preloadNeighbors = 'preloadNeighbors' in panoOptions ? panoOptions.preloadNeighbors : false;
    const { linkedPanos = true, instantTransitions = false, ...sdkOptions } = panoOptions;
    this.wantsLinkedPanos = linkedPanos;
    let panoOpts = {
      dataProvider: createMapillaryChunkedDataProvider(sdk.GraphDataProvider, { accessToken: panoOptions.accessToken }),
      container: canvasElem.id,
      component: {
        bearing: false, // The SDK's heading orb, which no page shows.
        // Pre-downloads assets (texture + mesh) for panos linked to the current one, so nearby moves load fast.
        // Only worth it when navigation mostly follows those links (Explore); a jump to an unrelated pano
        // (Validate, label popups) never hits the cache, so the prefetch bandwidth would be wasted there.
        cache: preloadNeighbors,
        direction: defaultNavigation, // Shows Mapillary's navigation arrows
        keyboard: false,
        marker: true, // TODO "Enable an interface for showing 3D markers in the viewer"
        tag: true, // TODO "Enable an interface for drawing 2D geometries on top of images"
        pointer: true, // "Enable mouse, pen, and touch interaction for zoom and pan"
        sequence: false, // The SDK's next/previous image strip, which no page shows.
        zoom: false, // The SDK's zoom buttons, which no page shows.
      },
    };
    panoOpts = { ...panoOpts, ...sdkOptions };
    if (instantTransitions) panoOpts.transitionMode = sdk.TransitionMode.Instantaneous;
    this.viewer = new sdk.Viewer(panoOpts);

    // Restrict to panoramas -- https://mapillary.github.io/mapillary-js/api/classes/viewer.Viewer/#setfilter
    this.viewer.setFilter(['==', 'cameraType', 'spherical']);

    // Initialize pano at the desired location.
    await this._moveToInitialLocation(panoOpts);

    // Set up event listeners. We hold a list and go through each listener ourselves to control their ordering.
    // Changing zoom fires 'fov' but not 'pov' event, but we consider that a pov change so we fire on either.
    const povChangeListener = async (e) => {
      for (const listener of this.povChangedListeners) await listener(e);
    };
    this.viewer.on('pov', povChangeListener);
    this.viewer.on('fov', povChangeListener);

    // Set up event listener on a pano change. Adding one to the front of the list that updates the image metadata.
    // We don't want to run it if the pano change happened through setPano/setLocation, since those functions
    // already update the metadata.
    this.updateImageData = (e) => {
      return this._getPanoramaCallback(e.image);
    };
    const panoChangeListener = async (e) => {
      // A move this class started is announced from setPano instead, once the metadata behind getPanoId() and
      // getPosition() has caught up with the new image; announced from here, on the SDK's own event, a listener
      // asking for the pano would still be told the previous one (#5480). A user move that cancels an in-flight
      // setPano goes unannounced, which only viewers with the SDK's own navigation on (not Explore) can hit.
      if (this.changingPanoOurselves) return;
      for (const listener of this.panoChangedListeners) await listener(e);
    };
    this.viewer.on('image', panoChangeListener);

    // TODO Maybe we could add the following two subscribers only if we aren't handling panning/zooming ourselves,
    //      which could be passed as a parameter. That logic could be applied to the other viewers as well.
    // Track heading and pitch (by way of tracking where the view is centered) on any pov change event.
    const povTracker = () => {
      this.viewer._navigator.stateService.getCenter().subscribe((newCenter) => {
        this.currCenter = newCenter;
      });
    };
    this.addListener('pov_changed', povTracker);
    povTracker(); // And run it once to start so that we have an initial heading/pitch recorded.

    // Track zoom level (by way of tracking the fov) by subscribing to changes to the renderCamera.
    await this.viewer._container.renderService.renderCamera$.subscribe((rc) => this._onRenderCamera(rc));

    // If defaultNavigation is enabled, we need a pano_changed listener to record the pano metadata after moving.
    if (defaultNavigation) {
      this.addListener('pano_changed', this.updateImageData);
    }

    // Can even set the width of the nav arrows?
    // https://mapillary.github.io/mapillary-js/api/interfaces/component.DirectionConfiguration/
    // TODO Might want to do that in defaultNavigation actually... They're kinda big.
  }

  getPanoId = () => {
    // Null until the first image has loaded: the tracker asks on every input event, including during init.
    return this.currImage ? this.currImage.id : null;
  };

  getPosition = () => {
    // Null until the first image has loaded.
    return this.currImage ? this.currImage.lngLat : null;
  };

  // The image's EXIF GPS fix; lngLat above is the SfM-computed position when Mapillary has one (#6055).
  getRawPosition = () => {
    return this.currImage ? (this.currImage.originalLngLat ?? this.currImage.lngLat) : null;
  };

  _getPanoramaCallback = async (newImage) => {
    const oldPov = this.currImage ? this.getPov() : null; // Save old pov so we can keep the same view.

    // Make sure that the node has the linked panos are initialized (in image._cache._spatialEdges.edges). The SDK
    // reports them in a separate graph request that can lag the image by seconds; a pano whose links never arrive in
    // time is still the right pano, so it resolves with none rather than failing the load (#5581).
    const edgesInitialized = new Promise((resolve) => {
      if (!this.wantsLinkedPanos) {
        resolve([]);
        return;
      }
      // Use links if they're already cached.
      if (newImage._cache._spatialEdges.cached) {
        resolve(newImage._cache._spatialEdges.edges);
      } else {
        let timer;
        const finish = (edges) => {
          clearTimeout(timer);
          this.viewer.off('spatialedges', linksListener);
          resolve(edges);
        };
        // Listen for the event that fires when the links are updated. The event names no image, and it can still be
        // reporting the image this one replaced, so edges from any other source are someone else's links.
        const linksListener = (e) => {
          if (!e.status.cached) return;
          if (e.status.edges.some((edge) => edge.source !== newImage.id)) return;
          finish(e.status.edges);
        };
        timer = setTimeout(() => {
          console.warn(`Mapillary linked panos for ${newImage.id} not ready; continuing without them.`);
          finish([]);
        }, MapillaryViewer.SPATIAL_EDGES_TIMEOUT_MS);
        this.viewer.on('spatialedges', linksListener);
      }
    });

    // Call a few async funcs to get metadata used by synchronous getPov() function.
    const gotCenter = this.viewer.getCenter();
    const gotFov = this.viewer.getFieldOfView();

    // Once all async processes have finished, let's fill in the currPanoData object.
    const [edges, newCenter, newFov] = await Promise.all([edgesInitialized, gotCenter, gotFov]);
    this.currImage = newImage;

    this.currCameraHeading = this.currImage.compassAngle;
    this.currCenter = newCenter;
    this.currVerticalFov = newFov;

    const pitchAndRoll = MapillaryViewer.extractPitchRoll(this.currImage.rotation);

    const linkedPanos = edges
      .filter((link) => link.data.direction === 9) // Filter for only panoramas.
      .map((link) => {
        // The worldMotionAzimuth is defined as "the counter-clockwise horizontal rotation angle from the
        // X-axis in a spherical coordinate system", so we need to adjust it to be like a compass heading.
        return {
          panoId: link.target,
          heading: util.math.toDegrees((Math.PI / 2 - link.data.worldMotionAzimuth) % (2 * Math.PI)),
        };
      });

    // To get various info about the pano -- https://mapillary.github.io/mapillary-js/api/classes/viewer.Image/
    // TODO merged, might want to record whether it's been merged thru sfm
    // TODO qualityScore is interesting: A number between zero and one determining the quality of the image.
    const panoDataParams = {
      panoId: this.currImage.id,
      source: this.getViewerType(),
      captureDate: new Date(this.currImage.capturedAt),
      width: this.currImage.width,
      height: this.currImage.height,
      tileWidth: this.currImage.width,
      tileHeight: this.currImage.height,
      lat: this.currImage.lngLat.lat,
      lng: this.currImage.lngLat.lng,
      cameraHeading: this.currImage.compassAngle,
      cameraPitch: pitchAndRoll?.pitch,
      cameraRoll: pitchAndRoll?.roll,
      copyright: this.currImage.creatorUsername,
      history: [], // TODO could use /images endpoint to fill this. But can also see history in the UI https://www.mapillary.com/app/user/uwrapid?lat=47.66374856411&lng=-122.28224790652&z=17&x=0.5871305676894112&y=0.5159912788583514&zoom=0&panos=true&focus=photo&pKey=134748085384999&my_coverage=false&user_coverage=false
      linkedPanos,
    };

    // Make sure that we keep the same pov in the new pano.
    if (oldPov) this.setPov(oldPov);

    this.currPanoData = new PanoData(panoDataParams);
    return this.currPanoData;
  };

  /**
   * Creates a bounding box around the given point with given radius, and creates a URL to fetch images in the box.
   *
   * @param {GeoJSON.Feature<GeoJSON.Point>} centerPoint - The center of the output bounding box
   * @param {number} radius - A distance (in km) to extend from the center point in each direction
   * @returns {string} A URL that can be called to fetch Mapillary images within the bounding box
   */
  #createPanoFetchUrl = (centerPoint, radius) => {
    // Create a bounding box using to search for imagery.
    const boundingBox = [
      turf.destination(centerPoint, radius, 270).geometry.coordinates[0], // West
      turf.destination(centerPoint, radius, 180).geometry.coordinates[1], // South
      turf.destination(centerPoint, radius, 90).geometry.coordinates[0],  // East
      turf.destination(centerPoint, radius, 0).geometry.coordinates[1],    // North
    ];

    // Parameters listed here: https://www.mapillary.com/developer/api-documentation#image
    const params = new URLSearchParams({
      access_token: this.viewer._navigator._api._data._accessToken,
      fields: 'id,geometry,computed_geometry,captured_at,sequence,width,camera_type,computed_rotation',
      is_pano: 'true',
      bbox: boundingBox.join(','),
    });

    return `https://graph.mapillary.com/images?${params.toString()}`;
  };

  /**
   * Scores a candidate Mapillary image for selection, balancing multiple factors.
   *
   * @param {Record<string, any>} pano - Raw pano object from the Mapillary API response.
   * @param {GeoJSON.Feature<GeoJSON.Point>} centerPoint - The target location we're trying to move to.
   * @param {string|null} currentSequenceId - The sequence ID of the current image (null on initial load).
   * @returns {number} A score between 0 and 1 where higher is better.
   */
  #scorePano = (pano, centerPoint, currentSequenceId) => {
    const scoring = util.pano.scoring('mapillary');
    // Judged at its SfM position, where a walk on the street stands on it, not by the nearer of its two (#6055): a
    // GPS fix lagging along the street would win a pano whose SfM position is tens of meters further on, leaving gaps.
    const [position] = MapillaryViewer.#coordinates(pano);
    const distToTarget = turf.distance(centerPoint, turf.point(position), { units: 'meters' });

    // Distance to target (dominant factor). Exponential decay, so at the default 10m scale:
    // 0m → 1.0, 10m → 0.37, 25m → 0.08.
    const distanceScore = Math.exp(-distToTarget / scoring.distanceDecayMeters);

    // Resolution: linear in width, capped. Against the default 16384px cap:
    // 2048 → 0.13, 5376 → 0.33, 8192 → 0.50, 12288 → 0.75, 16384 → 1.0. An unsized pano scores 0 rather than NaN,
    // which loses every > comparison in #selectBestPano and so could make a box of them read as no imagery at all
    // — the hazard PanoramaxViewer.#scorePano already guards. The offline port in check_streets_for_imagery.py
    // takes the same fallback, so the two rank an unsized pano the same way (#4411).
    const resolutionScore = Math.min((pano.width || 0) / scoring.maxImageWidthPx, 1);

    // Recency: exponential decay by age in years, so at the default 5-year scale:
    // fresh → 1.0, 3yr old → 0.55, 8yr → 0.20.
    const ageYears = (Date.now() - pano.captured_at) / util.pano.MS_PER_JULIAN_YEAR;
    const recencyScore = Math.exp(-ageYears / scoring.recencyDecayYears);

    // Sequence continuity: prefer staying in the current sequence for smoother navigation. This is the one term the
    // offline port in check_streets_for_imagery.py cannot mirror — sampling a street cold, there is no current pano.
    const sequenceScore = (currentSequenceId && pano.sequence === currentSequenceId) ? 1 : 0;

    return scoring.distanceWeight * distanceScore
      + scoring.resolutionWeight * resolutionScore
      + scoring.recencyWeight * recencyScore
      + scoring.sequenceWeight * sequenceScore;
  };

  /**
   * Camera pitch and roll in degrees from a Mapillary image's rotation, or null when the vector is malformed or tilted
   * past the server's limit (`window.mapillaryMaxPoseTiltDeg`, from `PanoDataService.MapillaryMaxPoseTiltDeg`).
   *
   * A line-for-line copy of `PanoDataService.mapillaryPitchRoll`, which fills the same columns for images no labeler
   * has opened, so both must give one answer per image; change them together. Past the limit the pose is a failed
   * reconstruction, and null leaves the stored value alone rather than overwriting the server's "unknown". The vector
   * is OpenSfM's world→camera axis-angle rotation (world = east/north/up, camera = x right, y down, z forward).
   *
   * @param {number[]} rotation - The image's `rotation` (Mapillary's `computed_rotation`).
   * @returns {?{pitch: number, roll: number}} Pitch (positive looking up) and roll (positive clockwise from behind the
   *   camera), or null.
   */
  static extractPitchRoll(rotation) {
    const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    const scale = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
    const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
    // A zero vector stays zero, so a camera pointing straight up or down gets roll 0.
    const unit = (a) => {
      const len = Math.sqrt(dot(a, a));
      return len > 0 ? scale(a, 1 / len) : a;
    };
    const clamp = (v) => Math.max(-1, Math.min(1, v));

    if (!Array.isArray(rotation) || rotation.length !== 3 || !rotation.every(Number.isFinite)) return null;
    const inverted = [-rotation[0], -rotation[1], -rotation[2]];
    const angle = Math.sqrt(dot(inverted, inverted));
    const axis = unit(inverted);
    // Rodrigues: v cos θ + (k × v) sin θ + k (k · v)(1 − cos θ).
    const rotate = (v) => add(
      add(scale(v, Math.cos(angle)), scale(cross(axis, v), Math.sin(angle))),
      scale(axis, dot(axis, v) * (1 - Math.cos(angle))),
    );

    const viewDir = rotate([0, 0, 1]);
    const upDir = rotate([0, -1, 0]);
    const tiltDeg = util.math.toDegrees(Math.acos(clamp(upDir[2])));
    if (tiltDeg > (window.mapillaryMaxPoseTiltDeg ?? Infinity)) return null;

    const worldUp = [0, 0, 1];
    const right = unit(cross(viewDir, worldUp));
    const expectedUp = unit(cross(right, viewDir));
    const pitch = util.math.toDegrees(Math.asin(clamp(viewDir[2])));
    const roll = util.math.toDegrees(Math.atan2(dot(upDir, right), dot(upDir, expectedUp)));
    return { pitch, roll };
  }

  /**
   * Builds sets of excluded pano IDs and captured_at timestamps. Mapillary has an issue where duplicate images
   * can exist with different IDs but the same captured_at, so searches filter on both.
   *
   * @param {Set<PanoData>} excludedPanos - Panos to exclude from a search.
   * @returns {{ excludedPanoIds: Set<string>, excludedTimestamps: Set<number> }}
   */
  #buildExclusionSets = (excludedPanos) => {
    return {
      excludedPanoIds: new Set([...excludedPanos].map((p) => p.getPanoId())),
      excludedTimestamps: new Set([...excludedPanos].map((p) => p.getProperty('captureDate').getTime())),
    };
  };

  /**
   * Searches for images near a point and picks the best viable candidate. Uses a prefetched search result if one
   * exists near the location, otherwise fetches from the API and caches it. If a prefetched search yields no
   * viable candidate (e.g. all excluded), falls back to a fresh API call centered exactly on the target, storing
   * those results in case they're useful later as well.
   *
   * @param {GeoJSON.Feature<GeoJSON.Point>} center - The target location.
   * @param {number} radius - Search radius in kilometers.
   * @param {Set<PanoData>} excludedPanos - Panos that are not viable candidates.
   * @returns {Promise<?Record<string, any>>} The best viable candidate pano from the Mapillary API, or null.
   */
  #searchAndSelectPano = async (center, radius, excludedPanos) => {
    const currSequenceId = this.currImage ? this.currImage.sequenceId : null;
    const { excludedPanoIds, excludedTimestamps } = this.#buildExclusionSets(excludedPanos);

    const prefetch = this.#findNearestPrefetch(center);
    let panos = await (prefetch ?? this.#storePrefetch(center, radius)).promise;
    let bestPano = this.#selectBestPano(panos, excludedPanoIds, excludedTimestamps, center, currSequenceId);

    if (!bestPano && prefetch) {
      panos = await this.#storePrefetch(center, radius).promise;
      bestPano = this.#selectBestPano(panos, excludedPanoIds, excludedTimestamps, center, currSequenceId);
    }
    return bestPano;
  };

  setLocation = async (latLng, excludedPanos = new Set()) => {
    const center = turf.point([latLng.lng, latLng.lat]);
    const radius = PanoViewer.SEARCH_RADIUS_M / 1000.0; // Convert search radius to kms.

    try {
      const bestPano = await this.#searchAndSelectPano(center, radius, excludedPanos);
      if (!bestPano) {
        // The search ran and came back with nothing the caller can use — either the location is genuinely empty or
        // its only images are ones already excluded. Both are answers, so both are NoImageryError; a failure to
        // reach Mapillary at all propagates untyped from the calls above instead (#4918).
        throw new NoImageryError(`No usable Mapillary image within ${radius * 1000}m of ${latLng.lat},${latLng.lng}.`);
      }

      // Load the pano. Say that it failed if it doesn't work after 10 seconds.
      // TODO If the pano fails to load, we should try the next closest pano. Getting an issue where the pano
      //      with ID 859880776211217 never loads, but there are plenty of others at that location.
      return await this.setPano(bestPano.id);
    } catch (error) {
      console.error('Error moving to location:', error);
      throw error;
    }
  };

  /**
   * Prefetches images near a location so that a subsequent setLocation() call can skip the API round-trip.
   * Safe to call multiple times — skips the fetch if a nearby prefetch already exists.
   * Call clearPrefetchCache() when moving to a new street.
   *
   * @param {{lat: number, lng: number}} latLng - The location to prefetch images for.
   */
  prefetchLocation = (latLng) => {
    const centerPoint = turf.point([latLng.lng, latLng.lat]);
    const radius = PanoViewer.SEARCH_RADIUS_M / 1000.0;
    if (!this.#findNearestPrefetch(centerPoint)) {
      this.#storePrefetch(centerPoint, radius);
    }
  };

  /**
   * Pre-downloads the pano that setLocation() would pick so a subsequent move there doesn't wait on the network. Runs
   * the same search + scoring as setLocation() (reusing prefetched search results when available) and warms
   * mapillary-js's cache with the winner.
   *
   * @param {{lat: number, lng: number}} latLng - The location the next move is expected to target.
   * @param {Set<PanoData>} excludedPanos - Panos the next move is expected to exclude.
   * @returns {Promise<void>}
   */
  preloadPanoNear = async (latLng, excludedPanos) => {
    try {
      const center = turf.point([latLng.lng, latLng.lat]);
      const radius = PanoViewer.SEARCH_RADIUS_M / 1000.0; // Convert search radius to kms.
      const bestPano = await this.#searchAndSelectPano(center, radius, excludedPanos);
      if (bestPano) this.#cachePanoAssets(bestPano.id);
    } catch (err) {
      console.warn('Failed to preload pano near', latLng, err);
    }
  };

  supportsLocationSearch = () => true;

  /**
   * See PanoViewer.findPanoNear(). The same search + scoring as setLocation(), stopping short of the move. Answers
   * from the prefetched searches when one covers the point, so a street that prefetchAlongStreet() primed is sampled
   * without any further API calls.
   */
  findPanoNear = async (latLng, excludedPanos = new Set()) => {
    const center = turf.point([latLng.lng, latLng.lat]);
    const radius = PanoViewer.SEARCH_RADIUS_M / 1000.0; // Convert search radius to kms.
    const bestPano = await PanoViewer._withTimeout(
      this.#searchAndSelectPano(center, radius, excludedPanos), PanoViewer.FIND_PANO_TIMEOUT_MS,
      `Mapillary search near ${latLng.lat},${latLng.lng}`,
    );
    if (!bestPano) return null;
    return { panoId: bestPano.id, ...MapillaryViewer.#positions(bestPano) };
  };

  /**
   * See PanoViewer.lookupPanoPosition(). Answers from mapillary-js's own graph first: spatial edges are computed
   * from images the SDK already loaded, so every arrow's destination is normally a node there, position included,
   * at no network cost. A node the graph has since evicted falls back to one Graph API read of the image.
   */
  lookupPanoPosition = async (panoId) => {
    const node = this.#graphNode(panoId);
    if (node && node.lngLat) {
      const raw = node.originalLngLat ?? node.lngLat;
      return { lat: node.lngLat.lat, lng: node.lngLat.lng, rawLat: raw.lat, rawLng: raw.lng };
    }

    const token = this.viewer._navigator._api._data._accessToken;
    const url = `https://graph.mapillary.com/${encodeURIComponent(panoId)}`
      + `?fields=geometry,computed_geometry&access_token=${token}`;
    const image = await (await fetch(url)).json();
    if (image.error) throw new Error(image.error.message);
    return MapillaryViewer.#positions(image);
  };

  /**
   * A Graph API image's two positions: the SfM-refined one as `lat/lng`, as mapillary-js's lngLat gives it, and the
   * raw GPS fix as `rawLat/rawLng`. Explore's walk picks between them by the street (Task.walkPosition, #6055).
   * @param {{geometry?: GeoJSON.Point, computed_geometry?: GeoJSON.Point}} image - From the Graph API.
   * @returns {?{lat: number, lng: number, rawLat: number, rawLng: number}} Null when the image has no position.
   */
  static #positions(image) {
    const coordinates = MapillaryViewer.#coordinates(image);
    if (!coordinates) return null;
    const [[lng, lat], [rawLng, rawLat]] = coordinates;
    return { lat, lng, rawLat, rawLng };
  }

  /**
   * A Graph API image's SfM-refined and raw coordinates, each standing in for the other when Graph gives only one.
   * Checked per field, as check_streets_for_imagery.py's _coordinates does: Graph answers a missing value with the key
   * present and null, and a position needs at least [lng, lat].
   * @param {{geometry?: ?GeoJSON.Point, computed_geometry?: ?GeoJSON.Point}} image - From the Graph API.
   * @returns {?[number[], number[]]} `[refined, raw]`, each `[lng, lat]`; null when the image has no position.
   */
  static #coordinates(image) {
    const read = (geometry) => (geometry?.coordinates?.length >= 2 ? geometry.coordinates : null);
    const refined = read(image.computed_geometry);
    const raw = read(image.geometry);
    if (!refined && !raw) return null;
    return [refined || raw, raw || refined];
  }

  /**
   * The SDK's graph node for an image id, if it holds one. The graph sits behind a hot replayed observable, so a
   * subscribe delivers the current graph synchronously; there is no public accessor for it.
   * @param {string} panoId - The Mapillary image id.
   * @returns {?{lngLat: ?{lat: number, lng: number}, originalLngLat?: {lat: number, lng: number}}} The mapillary-js
   *     Image, or null when the graph doesn't hold
   *     it (or the internals moved).
   */
  #graphNode = (panoId) => {
    try {
      let graph = null;
      const subscription = this.viewer._navigator.graphService._graph$.subscribe((g) => {
        graph = g;
      });
      subscription.unsubscribe();
      return graph && graph.hasNode(panoId) ? graph.getNode(panoId) : null;
    } catch {
      return null;
    }
  };

  /**
   * Warms mapillary-js's cache for the given image: downloads its metadata, texture, and mesh so that a later moveTo()
   * doesn't hit the network. Uses the same internal graphService call that mapillary-js's own cache component uses for
   * neighbor prefetching — there is no public API for caching an arbitrary image.
   *
   * @param {string} panoId - The Mapillary image ID to cache.
   */
  #cachePanoAssets = (panoId) => {
    this.viewer._navigator.graphService.cacheImage$(panoId).subscribe({ error: () => {} });
  };

  /**
   * See PanoViewer.prefetchPano(). Validate calls it for the next labels (#5581), since a jump to an unrelated pano
   * never benefits from the SDK's own neighbor cache. Guarded because it reaches into SDK internals: a prefetch that
   * can't run must never break the label that asked for it.
   * @param {string} panoId - The Mapillary image id to warm.
   * @returns {void}
   */
  prefetchPano = (panoId) => {
    try {
      this.#cachePanoAssets(panoId);
    } catch (err) {
      console.warn(`Could not prefetch Mapillary pano ${panoId}:`, err);
    }
  };

  /**
   * Asks the Graph API whether an image still exists, to classify a load that failed.
   *
   * Only an answer that names the image as missing counts as "no": Graph's 404, or code 100 with subcode 33 ("does not
   * exist, cannot be loaded due to missing permissions, or does not support this operation"), which is what it
   * answers for a deleted image id. Code 100 alone is Graph's generic invalid-parameter error, which a malformed
   * request also earns. A rate limit, an expired token, a 5xx, or no answer inside the budget is "unknown", because
   * the caller treats "no" as grounds to drop what needed the pano and must not do that on a guess (#5581).
   * @param {string} panoId - The Mapillary image id.
   * @returns {Promise<?boolean>} True if Graph returned the image, false if it said the image is missing, null if it
   *     couldn't say. Never rejects.
   */
  #panoExists = async (panoId) => {
    try {
      const token = this.viewer._navigator._api._data._accessToken;
      const url = `https://graph.mapillary.com/${encodeURIComponent(panoId)}?fields=id&access_token=${token}`;
      // The signal cancels the request itself when the budget runs out, so an abandoned check doesn't hold a
      // connection on the network that made the load fail; _withTimeout still bounds a browser without it.
      const signal = typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(MapillaryViewer.EXISTS_CHECK_TIMEOUT_MS)
        : undefined;
      const { status, body } = await PanoViewer._withTimeout((async () => {
        const response = await fetch(url, { signal });
        return { status: response.status, body: await response.json().catch(() => null) };
      })(), MapillaryViewer.EXISTS_CHECK_TIMEOUT_MS, `Mapillary existence check for ${panoId}`);

      if (status === 404 || (body?.error?.code === 100 && body.error.error_subcode === 33)) return false;
      if (body && body.id) return true;
      return null;
    } catch (err) {
      console.warn(`Could not check whether Mapillary pano ${panoId} exists:`, err);
      return null;
    }
  };

  /**
   * Turns a failed load into the error setPano() promises its callers (see PanoViewer.setPano()).
   *
   * Only Graph saying the image is gone makes it a NoImageryError. When Graph can't be asked, the failure is retryable
   * whatever the SDK said: offline, a 429 or a 5xx makes the SDK's own request fail in milliseconds rather than time
   * out, and the existence check then fails on the same network, so reading that as "missing" would drop the label
   * on exactly the outage the check exists to see through (#5581).
   * @param {string} panoId - The pano that failed to load.
   * @param {unknown} err - What the load rejected with: the SDK's error, _withTimeout's TimeoutError, or a failure
   *     reading the loaded image's metadata.
   * @param {number} elapsedMs - How long the load ran.
   * @returns {Promise<Error>} The error to throw: NoImageryError when Graph says the pano is gone, PanoLoadTimeoutError
   *     when the load ran out of time or Graph couldn't say, otherwise (the pano exists) the SDK's error.
   */
  #classifyLoadFailure = async (panoId, err, elapsedMs) => {
    const exists = await this.#panoExists(panoId);
    if (exists === false) {
      return new NoImageryError(`Mapillary image ${panoId} no longer exists.`, { cause: err });
    }
    if (exists === null || (err instanceof Error && err.name === 'TimeoutError')) {
      return new PanoLoadTimeoutError(panoId, elapsedMs, { cause: err });
    }
    return err instanceof Error ? err : new Error(`Failed to load Mapillary pano ${panoId}`, { cause: err });
  };

  /**
   * Creates a prefetch entry for the given location, stores it, and returns it.
   *
   * @param {GeoJSON.Feature<GeoJSON.Point>} centerPoint
   * @param {number} radius - Search radius in kilometers.
   * @returns {{ centerPoint: GeoJSON.Feature<GeoJSON.Point>, promise: Promise<Array> }}
   */
  #storePrefetch = (centerPoint, radius) => {
    const entry = { centerPoint, promise: this.#fetchImages(centerPoint, radius) };
    this.prefetchedSearches.push(entry);
    return entry;
  };

  /**
   * Clears all prefetched image search results. Should be called when the user moves to a new street.
   */
  clearPrefetchCache = () => {
    this.prefetchedSearches = [];
  };

  /**
   * Finds the nearest prefetched search result to the given point, if one is close enough to be useful.
   *
   * @param {GeoJSON.Feature<GeoJSON.Point>} centerPoint - The target location.
   * @returns {{ centerPoint: GeoJSON.Feature<GeoJSON.Point>, promise: Promise<Array> }|null}
   */
  #findNearestPrefetch = (centerPoint) => {
    let nearest = null;
    let nearestDist = Infinity;
    for (const entry of this.prefetchedSearches) {
      const dist = turf.distance(centerPoint, entry.centerPoint, { units: 'kilometers' });
      if (dist < nearestDist) {
        nearestDist = dist;
        nearest = entry;
      }
    }
    // Only use the prefetch if the target is within 5 meters of a fetched location.
    return nearestDist < 0.005 ? nearest : null;
  };

  /**
   * Fetches Mapillary images near the given point, retrying with smaller radii if the API returns too many results.
   *
   * @param {GeoJSON.Feature<GeoJSON.Point>} centerPoint - The center of the search area.
   * @param {number} radius - The search radius in kilometers.
   * @returns {Promise<Array>} Raw pano objects from the Mapillary API.
   */
  #fetchImages = async (centerPoint, radius) => {
    // Docs for how to filter images: https://www.mapillary.com/developer/api-documentation#image
    // TODO don't send accessToken in the URL: https://www.mapillary.com/developer/api-documentation#authentication
    // NOTE The 'limit' API param doesn't do what it says. Including it can make the API return no images when the
    //      limit is set to something greater than 0 and we get images if we exclude the limit param. Don't use it!
    while (radius > 0) {
      const url = this.#createPanoFetchUrl(centerPoint, radius);
      const response = await fetch(url);
      const data = await response.json();

      if (data.data) {
        return data.data;
      } else if (data.error && data.error.code === 1) {
        // If there were too many images in the bounding box, API fails. Try with a smaller area.
        radius -= 0.01;
      } else if (data.error) {
        throw new Error(data.error.message);
      } else {
        throw new Error(JSON.stringify(data));
      }
    }
    return [];
  };

  /**
   * Filters and scores a list of candidate panos, returning the best one (or null if none are viable).
   *
   * @param {Array} panos - Raw pano objects from the Mapillary API.
   * @param {Set<string>} excludedPanoIds - Pano IDs to exclude.
   * @param {Set<number>} excludedTimestamps - Capture timestamps to exclude (handles duplicate Mapillary images).
   * @param {GeoJSON.Feature<GeoJSON.Point>} centerPoint - The target location.
   * @param {string|null} currentSequenceId - The sequence ID of the current image (null on initial load).
   * @returns {?Record<string, any>} The best candidate pano, or null if none are viable.
   */
  #selectBestPano = (panos, excludedPanoIds, excludedTimestamps, centerPoint, currentSequenceId) => {
    // An image Graph gives no position can't be stood on, so it is no candidate, as in check_streets_for_imagery.py.
    const candidates = panos.filter((pano) => MapillaryViewer.#coordinates(pano)
      && !excludedPanoIds.has(pano.id) && !excludedTimestamps.has(pano.captured_at));

    let bestPano = null;
    let bestScore = -1;
    for (const pano of candidates) {
      const score = this.#scorePano(pano, centerPoint, currentSequenceId);
      if (score > bestScore) {
        bestPano = pano;
        bestScore = score;
      }
    }
    return bestPano;
  };

  /**
   * See PanoViewer.setPano(), including how a rejection is typed.
   * @param {string} panoId - The Mapillary image id to move to.
   * @returns {Promise<PanoData>}
   */
  setPano = async (panoId) => {
    this.setPanoSeq += 1;
    const seq = this.setPanoSeq;
    this.changingPanoOurselves = true;
    const startedAt = Date.now();
    try {
      // The metadata read shares the classification: a failure there after the move is still a pano that didn't
      // load, and the caller decides from the error's type whether to try it again.
      const image = await PanoViewer._withTimeout(
        this.viewer.moveTo(panoId), MapillaryViewer.PANO_LOAD_TIMEOUT_MS, `Mapillary pano ${panoId}`,
      );
      const panoData = await this._getPanoramaCallback(image);
      if (seq === this.setPanoSeq) this.#announcePanoChanged(image);
      return panoData;
    } catch (err) {
      // A newer setPano() superseded this one, so there is nothing to classify: the pano was never in question.
      if (err instanceof Error && err.name === 'CancelMapillaryError') throw err;
      const classified = await this.#classifyLoadFailure(panoId, err, Date.now() - startedAt);
      console.error(`Failed to load Mapillary pano ${panoId}:`, classified);
      throw classified;
    } finally {
      // A failed load never reaches _getPanoramaCallback, which is otherwise what clears this, and a flag left set
      // would make the next nav-arrow move skip its metadata update. A superseded call leaves it to the newest one.
      if (seq === this.setPanoSeq) this.changingPanoOurselves = false;
    }
  };

  /**
   * Tells the pano_changed listeners about a move this class made, now that the getters answer for the new image
   * (the SDK's own 'image' event, which fires before they do, was held back for it). Fire-and-forget: the move has
   * succeeded, so neither a listener's failure nor its slowness (SpeedLimit's waits on a fetch) may fail or delay
   * it. updateImageData has just run, so it is the one listener not called again.
   * @param {object} image - The SDK Image the viewer now shows.
   */
  #announcePanoChanged(image) {
    const event = { image, target: this.viewer, type: 'image' };
    for (const listener of this.panoChangedListeners) {
      if (listener === this.updateImageData) continue;
      Promise.resolve()
        .then(() => listener(event))
        .catch((err) => console.error('pano_changed listener failed', err));
    }
  }

  getLinkedPanos = () => {
    return this.currPanoData.getProperty('linkedPanos');
  };

  /**
   * See PanoViewer.getPovFrame(). getPov() reads a spot on the image, and a Mapillary image need not be level (a
   * helmet or a tilted mount), so the image's pose is reported. Null for a pose the server would reject as a failed
   * reconstruction (extractPitchRoll's limit), where turning by it would do more harm than good.
   * @returns {?{rotation: number[], cameraHeading: number}}
   */
  getPovFrame = () => {
    const rotation = this.currImage?.rotation;
    if (!rotation || !MapillaryViewer.extractPitchRoll(rotation)) return null;
    return { rotation, cameraHeading: this.currCameraHeading };
  };

  getPov = () => {
    // Where the viewport is centered on the image is stored in this.currCenter. Use this to compute heading/pitch.
    const headingPixelZero = (this.currCameraHeading - 180 + 360) % 360;
    const currHeading = ((360 * this.currCenter[0]) + headingPixelZero + 360) % 360;
    const currPitch = -180 * (this.currCenter[1] - 0.5);

    // Use this.currVerticalFov and the viewport's live aspect ratio to calculate the horizontal fov. Can then
    // convert this into the zoom level that we use throughout our system.
    const horizontalFov = util.pano.vFovToHFov(this.currVerticalFov, this.currAspect || this._viewportAspect());

    return {
      heading: currHeading,
      pitch: currPitch,
      zoom: util.pano.fovToZoom(horizontalFov),
    };
  };

  /**
   * See PanoViewer.setPov(). Returns nothing to wait on: MapillaryJS 4.1.2's setCenter and setFieldOfView return
   * undefined, whatever its API docs say, and the SDK applies and draws the new view on its own animation frames. A
   * caller that must not show the old heading waits for frames after this returns (Validate's reveal, #5582).
   * @param {{heading: number, pitch: number, zoom?: number}} pov - Where to aim; a missing zoom keeps the current one.
   * @returns {void}
   */
  setPov = (pov) => {
    // Find x-position of requested heading on the underlying image [0,1]. To do this, we find the difference b/w
    // requested heading and the heading for the start of the image (which is cameraHeading - 180), divide by 360.
    const headingPixelZero = (this.currCameraHeading - 180 + 360) % 360;
    const x = (((pov.heading - headingPixelZero) + 360) % 360) / 360;

    // Find y-position of requested pitch on underlying image [0,1]. Requested pitch is wrt the center of the image.
    const y = 0.5 - pov.pitch / 180;

    // Set the x/y position of the camera based on the requested heading/pitch.
    // NOTE despite not returning a Promise, setCenter() happens async, so we save it in this.currCenter as well.
    this.viewer.setCenter([x, y]);
    this.currCenter = [x, y];

    // Convert zoom to a horizontal fov, and then convert to the vertical fov used by Mapillary.
    pov.zoom = pov.zoom || this.getPov().zoom || 1;
    const horizontalFov = util.pano.zoomToFov(pov.zoom);
    const verticalFov = util.pano.hFovToVFov(horizontalFov, this.currAspect || this._viewportAspect());
    // NOTE despite not returning a Promise, setFieldOfView() happens async, so we save it in this.currVerticalFov.
    // Mirror the SDK's own clamp into that cache, or getPov() reports a zoom the viewer isn't showing: a portrait
    // viewport asks for more than 90° at wide zooms, a landscape one for less than 14.25° at zoom 3. It only has
    // to bridge one frame — the renderCamera$ subscription replaces it with the rendered fov on the next tick.
    this.viewer.setFieldOfView(verticalFov);
    this.currVerticalFov = Math.min(MapillaryViewer.#MAX_VERTICAL_FOV,
      Math.max(MapillaryViewer.#MIN_VERTICAL_FOV, verticalFov));
  };

  hideNavigationArrows = () => {
    return this.viewer.deactivateComponent('direction');
  };

  showNavigationArrows = () => {
    return this.viewer.activateComponent('direction');
  };

  /**
   * Caches what the render camera reports, and treats a change of the container's aspect as a POV change.
   *
   * The camera keeps its vertical field of view across a resize, so the horizontal one, and the zoom getPov()
   * reports, moves with the box; the SDK applies the new size in its own render loop, and this tick is the first
   * moment the new camera exists. A page that redrew its labels when resize() returned kept the old projection until
   * the next pan moved them (#5085), so the listeners hear about it from here, once, when the aspect has changed.
   * @param {{perspective: {fov: number, aspect: number}, _currentImageId?: string}} rc - The SDK's render camera:
   *   the vertical fov in degrees, the container's aspect, and the image it is on.
   */
  _onRenderCamera(rc) {
    const currImageId = this.currPanoData ? this.currPanoData.getPanoId() : undefined;
    if (!currImageId || currImageId === rc._currentImageId) {
      this.currVerticalFov = rc.perspective.fov;
    }
    // The aspect is container geometry, not image state, so cache it on every tick regardless of which image the
    // camera is on; a container resize/rotation fires this subscription, keeping the cache current (#4852).
    if (rc.perspective.aspect > 0 && rc.perspective.aspect !== this.currAspect) {
      const first = this.currAspect === undefined;
      this.currAspect = rc.perspective.aspect;
      // The first tick is the viewer coming up, not a resize; there is nothing drawn against an older aspect yet.
      if (!first) for (const listener of this.povChangedListeners) listener();
    }
  }

  resize = () => {
    this.viewer.resize();
    // The camera keeps its vertical fov across a resize, so the horizontal one, and the zoom getPov() reports, is
    // set by the container's new shape, which the SDK renders on a later tick and whose render-camera stream was not
    // seen to report until the camera next moved (#5085). The container's box is what it will render at, so getPov()
    // reads the new aspect from there now, and a page redrawing its labels as soon as this returns gets the right
    // projection; the render camera confirms it, or corrects it, when it ticks (_onRenderCamera).
    this.currAspect = this._viewportAspect();
    this._firePovChangedAfterResize();
  };

  /**
   * See PanoViewer.publicViewerLink().
   * @param {string} panoId
   * @param {{center?: number[]}} opts
   * @returns {{url: string, i18nKey: string}}
   */
  publicViewerLink(panoId, { center }) {
    // TODO: include zoom parameter once we can retrieve it synchronously from the viewer.
    const centerStr = center ? `&x=${center[0]}&y=${center[1]}` : '';
    return {
      url: `https://www.mapillary.com/app/?pKey=${panoId}&focus=photo${centerStr}`,
      i18nKey: 'common:pano-info.view-in-mapillary',
    };
  }
}
