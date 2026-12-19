/**
 * Abstract base class defining the common panorama viewer interface.
 */

import { NoImageryError } from './NoImageryError.js';
import { util } from '../utilities.js';
/** @typedef {import('./PanoData.js').PanoData} PanoData */

export class PanoViewer {
  /**
   * The imagery source a subclass shows, like 'gsv'. Each subclass sets its own.
   * @type {string}
   */
  static SOURCE;
  /** The class the provider's library puts on the canvas it draws into; each viewer sets its own. */
  static CANVAS_CLASS;

  /**
   * Whether the viewer draws a new pano on its canvas before setPano() resolves, and so at whatever heading the
   * previous pano was left at (#5582). Mapillary and Panoramax start drawing as soon as the new image's texture
   * arrives and only report the load finished later; GSV swaps panos in about 50 ms, so for it keeping the outgoing
   * image up during the load is right (#5208). A page that aims each pano itself keeps such a viewer's canvas
   * unpainted until it has, rather than letting the validator see the new pano pointed the old way.
   * @type {boolean}
   */
  static PAINTS_DURING_LOAD = false;

  /**
   * How far from a requested location a pano may be and still count as "here", in meters. Every location search asks
   * the provider for this radius and holds its reply to it, since providers treat it as a hint (#5114). Explore's
   * street sweeps and tools/city/check_streets_for_imagery.py mirror it; Task reads it.
   */
  static SEARCH_RADIUS_M = 25;

  /**
   * The pano on screen, or the previous one while the next is loading. Undefined until the first pano loads.
   * @type {PanoData|undefined}
   */
  currPanoData;

  /**
   * The type of panorama viewer.
   * @type {string}
   */
  viewerType;

  /**
   * The class name for the canvas that shows the image. Used for taking screenshots.
   * @type {string}
   */
  canvasClass;

  /**
   * A list of functions to execute (in order) after moving to a new pano.
   * @type {Function[]}
   */
  panoChangedListeners = [];

  /**
   * A list of functions to execute (in order) after the pov changes.
   * @type {Function[]}
   */
  povChangedListeners = [];

  /**
   * Subscribers to _fireDiagnostic.
   * @type {Array<(name: string, details: Record<string, string>) => void>}
   */
  diagnosticListeners = [];

  /**
   * Which initial seed successfully placed the viewer: 'pano' when startPanoId loaded, 'latLng' when a
   * startLatLng/backupLatLngs candidate did. Undefined until _moveToInitialLocation() succeeds.
   * @type {('pano'|'latLng'|undefined)}
   */
  initialSeed;

  /**
   * The element the viewer renders into. create() sets this before initialize() runs so that it is available to
   * any code the initialization path calls (e.g. an early getPov()). _viewportAspect() measures it to derive the
   * live aspect ratio for fov↔zoom conversion (#4852).
   * @type {(Element|undefined)}
   */
  canvasElem;

  /**
   * Private constructor to prevent direct instantiation.
   */
  constructor() {
    if (new.target === PanoViewer) {
      throw new Error('Cannot instantiate abstract class directly');
    }
    this.viewerType = new.target.SOURCE;
    this.canvasClass = new.target.CANVAS_CLASS;
  }

  /**
   * Initializes the panorama viewer with the given canvas element and options.
   * @param {Element} _canvasElem
   * @param {object} _panoOptions - Object containing initialization options
   * @param {string} [_panoOptions.startPanoId] - Pano to start at; either this or startLatLng is required
   * @param {{lat: number, lng: number}} [_panoOptions.startLatLng] - Start loc; either this or startPanoId is required
   * @param {boolean} [_panoOptions.preloadNeighbors=false] - Pre-download panos linked to the current one, so that
   *     moving to them is fast. Only supported by Mapillary; other viewers ignore it.
   * @returns {Promise<void>}
   * @abstract
   */
  initialize(_canvasElem, _panoOptions = {}) {
    return Promise.reject(new Error('Subclasses must implement initialize()'));
  }

  /**
   * Factory method to create and initialize instances. Ex: `const viewer = await GsvViewer.create(canvasElem);`.
   * @template {PanoViewer} T
   * @this {new () => T}
   * @param {HTMLElement} canvasElem
   * @param {Record<string, any>} [panoOptions] - Passed to the subclass's initialize(), which lists what it takes.
   * @returns {Promise<T>} The viewer, typed as the subclass it was called on.
   * @static
   */
  static async create(canvasElem, panoOptions = {}) {
    // Mapillary (and the Infra3d fork of it) style their render canvas `position: absolute` with no offsets, so
    // it sits at its *static position* — which an inherited `text-align: center` places at the middle of the
    // line box. Under a centering ancestor (mobile Validate's body/.tool-ui) that shifted the canvas right by
    // half the mount's width, leaving the left half blank (#4999). The mount hosts SDK-positioned chrome, never
    // flowed text, so pinning it left is safe for every provider and spares each page from knowing about this.
    canvasElem.style.textAlign = 'left';
    const newViewer = new this();
    newViewer.canvasElem = canvasElem;
    // A lost WebGL context (GPU reset, memory pressure) leaves the pano black with no error from any provider, so it
    // is recorded from the mount for all of them. Capture phase: it fires on the provider's canvas and doesn't bubble.
    canvasElem.addEventListener('webglcontextlost', () => newViewer._fireDiagnostic('WebGLContextLost'), true);
    await newViewer.initialize(canvasElem, panoOptions);
    return newViewer;
  }

  /**
   * Records a failure or recovery inside the viewer that no return value carries (a token renewed or lost, a WebGL
   * context lost, an SDK that never came up). A page with a tracker subscribes via addListener('diagnostic'); one
   * without still gets the event into webpage_activity, so a black viewer anywhere leaves a trace. Users can't be
   * asked to open DevTools, so this is the record a bug report gets checked against.
   * @param {string} name - CamelCase event name; trackers log it as `PanoViewer_<name>`.
   * @param {Record<string, string|number|boolean|null|undefined>} [details] - Short values kept with the event,
   *     flattened to the `k:v,k:v` alphabet both trackers join notes with.
   * @protected
   */
  _fireDiagnostic(name, details = {}) {
    const safeDetails = Object.fromEntries(Object.entries(details)
      .filter(([, value]) => value !== undefined && value !== null)
      .map(([key, value]) => [key, String(value).replace(/[,:]/g, ';').slice(0, 80)]));
    console.warn(`PanoViewer_${name}`, safeDetails);
    if (this.diagnosticListeners.length > 0) {
      for (const listener of this.diagnosticListeners) listener(name, safeDetails);
      return;
    }
    const suffix = Object.entries(safeDetails).map(([key, value]) => `_${key}=${value}`).join('');
    window.logWebpageActivity?.(`PanoViewer_${name}${suffix}`, true);
  }

  /**
   * The live width:height aspect ratio of the element the pano renders in, for fov↔zoom conversion (#4852).
   *
   * Falls back to the fixed Explore-canvas ratio when the element has no measurable box yet (not laid out, or
   * `display: none` — e.g. the label-detail popup pano while hidden), which keeps the conversion stable until a
   * real measurement exists.
   *
   * Measures the mount container, which stands in for the render canvas because no viewer draws its own toolbars
   * inside it. One that did (Infra3D's topbar/toolbar/cockpit) would render into a shorter canvas than this, and
   * would need to measure `canvasElem.querySelector('.' + canvasClass)`.
   *
   * @returns {number} The viewport aspect ratio, or util.EXPLORE_CANVAS_ASPECT_RATIO if it can't be measured.
   * @protected
   */
  _viewportAspect() {
    const rect = this.canvasElem?.getBoundingClientRect();
    return rect && rect.width > 0 && rect.height > 0 ? rect.width / rect.height : util.EXPLORE_CANVAS_ASPECT_RATIO;
  }

  /**
   * Moves to the first initial location with usable imagery: startPanoId if given, falling back to startLatLng
   * followed by each point in backupLatLngs. Called from subclasses' initialize() implementations.
   * @param {Record<string, any>} panoOptions - Initialization options. Reads `startPanoId` (tried first),
   *     `startLatLng` (the preferred location), and `backupLatLngs` (fallback locations, tried in order).
   * @returns {Promise<void>} Rejects only when every given seed fails. The rejection is a NoImageryError only when
   *     every candidate location answered "nothing here"; if any failed for another reason, that error is rethrown
   *     as-is so callers can tell "this street is empty" from "we couldn't ask" (#4918)
   * @protected
   */
  async _moveToInitialLocation(panoOptions) {
    if (panoOptions.startPanoId) {
      try {
        await this.setPano(panoOptions.startPanoId);
        this.initialSeed = 'pano';
        return;
      } catch (err) {
        // A dead pano says nothing about the street (#4635), so fall through to the lat/lngs when we have them.
        if (!panoOptions.startLatLng) throw err;
      }
    }
    if (panoOptions.startLatLng) {
      const candidates = [panoOptions.startLatLng, ...(panoOptions.backupLatLngs ?? [])];
      const failures = [];
      for (const latLng of candidates) {
        try {
          await this.setLocation(latLng);
          this.initialSeed = 'latLng';
          return;
        } catch (err) {
          failures.push(err);
        }
      }
      // One candidate that failed for a non-imagery reason leaves the stretch of street it covered unknown, not
      // empty, so its error wins over the emptiness the other candidates found. Surfacing the first such failure
      // rather than the last keeps the root cause (e.g. the maps library never loaded) at the top of the chain.
      if (!NoImageryError.allNoImagery(failures)) {
        throw failures.find((err) => !(err instanceof NoImageryError));
      }
      throw new NoImageryError(
        `No imagery at any of the ${candidates.length} candidate points along the street.`,
        { cause: failures[failures.length - 1] },
      );
    }
  }

  /**
   * Gets the current viewer type.
   * @returns {string} The current viewer type.
   */
  getViewerType() {
    return this.viewerType;
  }

  /**
   * The provider's public-site link for viewing a pano — the one URL shape every surface that links out to the
   * provider shares (PanoInfoPopover's view-in-pano link, the label card's address link).
   * @param {string} _panoId - The pano/image ID to link to.
   * @param {object} [_opts]
   * @param {number} [_opts.heading] - Camera heading to open the viewer at (GSV).
   * @param {number} [_opts.pitch] - Camera pitch to open the viewer at (GSV).
   * @param {Array<number>} [_opts.center] - Normalized [x, y] view center to open the viewer at (Mapillary).
   * @returns {?{url: string, i18nKey: string}} The URL plus the i18n key naming the destination, or null for
   *     providers without a public viewer (e.g. Infra3d).
   */
  publicViewerLink(_panoId, _opts) {
    return null;
  }

  /**
   * Gets the CSS class for the canvas that shows the image. Used for taking screenshots.
   * @returns {string} The CSS class for the canvas that shows the image.
   */
  getCanvasClass() {
    return this.canvasClass;
  }

  /**
   * Gets the unique identifier of the current panorama.
   * @returns {string} The current panorama ID.
   * @abstract
   */
  getPanoId() {
    throw new Error('getPanoId() must be implemented by subclass');
  }

  /**
   * Gets the lat/lng location of the current panorama.
   * @returns {{lat: number, lng: number}} The current location with lat and lng properties.
   * @abstract
   */
  getPosition() {
    throw new Error('getPosition() must be implemented by subclass');
  }

  /**
   * The current pano's raw GPS fix, for a provider whose getPosition() is a refined one (Mapillary's SfM position).
   * Explore's walk falls back to it when the refined position has drifted off the street (Task.walkPosition, #6055).
   * Every other provider has one position, so the default is getPosition().
   * @returns {?{lat: number, lng: number}} Null until the first pano has loaded.
   */
  getRawPosition() {
    return this.getPosition();
  }

  /**
   * Sets the panorama to the location closest to the specified lat/lng.
   * @param {{lat: number, lng: number}} _latLng - The desired location to move to.
   * @param {Set<PanoData>} [_excludedPanos=new Set()] - Set of PanoData objects that are not valid images to move to.
   * @returns {Promise<PanoData>} The panorama data object. Rejects if closest image is in excludedPanos or none found.
   * @abstract
   */
  setLocation(_latLng, _excludedPanos = new Set()) {
    return Promise.reject(new Error('setLocation(latLng, excludedPanos) must be implemented by subclass'));
  }

  /**
   * Prefetches images near a location to reduce latency on a subsequent setLocation() call.
   * No-op by default; override in subclasses that support prefetching.
   * @param {{lat: number, lng: number}} _latLng
   */
  prefetchLocation(_latLng) {}

  /**
   * Clears all prefetched image search results. Call when moving to a new street.
   * No-op by default; override in subclasses that support prefetching.
   */
  clearPrefetchCache() {}

  /**
   * Pre-downloads the pano that setLocation() would pick near the given location, so a subsequent move there
   * doesn't wait on the network. No-op by default; override in subclasses that support preloading.
   * @param {{lat: number, lng: number}} _latLng - The location the next move is expected to target.
   * @param {Set<PanoData>} _excludedPanos - Panos the next move is expected to exclude.
   * @returns {Promise<void>}
   */
  async preloadPanoNear(_latLng, _excludedPanos) {}

  /**
   * Starts downloading a pano the page expects to show soon, without moving to it, so the later setPano() finds it
   * in the provider's cache. Fire-and-forget: a prefetch that fails costs nothing, since setPano() fetches anyway.
   * No-op by default; override in providers whose SDK can cache an image it isn't showing.
   * @param {string} _panoId - The provider's id for the pano.
   * @returns {void}
   */
  prefetchPano(_panoId) {}

  /**
   * Whether findPanoNear() can answer "nothing here" where setLocation() would still land on a pano. If so, callers
   * must not act on an empty answer (ending a street, passing a point over).
   * @returns {boolean}
   */
  findPanoNearCanMiss() {
    return false;
  }

  /**
   * Whether this provider can search for a pano by location, and so answer findPanoNear() with more than null.
   * Callers that would otherwise sample a whole street for nothing (Pannellum) check this first. False by default;
   * a provider that implements findPanoNear() overrides it.
   * @returns {boolean}
   */
  supportsLocationSearch() {
    return false;
  }

  /**
   * Finds the pano that setLocation() would move to near a location, without moving. A metadata-only lookup for
   * callers that want to know where imagery is before the user goes there: Explore's forward crumbs on the minimap
   * (#4669), which mark the panos ahead on the street being audited even where the provider's link graph dead-ends.
   *
   * Runs the same provider search + scoring as setLocation() and honours the same exclusions, so the answer is the
   * pano a move to `latLng` would land on. Must not change what the viewer shows or any current/previous pano state,
   * and must not fire pano_changed. Providers that prefetch searches (prefetchLocation) answer from that cache when
   * one covers the point, so sampling a street that prefetchAlongStreet() already primed costs no network.
   *
   * @param {{lat: number, lng: number}} _latLng - The location to look near; the radius is setLocation()'s.
   * @param {Set<PanoData>} [_excludedPanos] - Panos that don't count (already visited, stuck), as in setLocation().
   * @returns {Promise<?{panoId: string, lat: number, lng: number, rawLat?: number, rawLng?: number}>} The pano's id and
   *     camera position, plus its raw GPS fix where that is a separate one (see getRawPosition()), or null when
   *     the search completed and found nothing usable, the cases setLocation() rejects with NoImageryError. Rejects
   *     only when the provider couldn't be asked (network, SDK, timeout), so a caller can tell "empty" from
   *     "unknown" (#4918). The default resolves null: a provider with no location search (Pannellum) simply has no
   *     crumbs to offer.
   */
  findPanoNear(_latLng, _excludedPanos = new Set()) {
    return Promise.resolve(null);
  }

  /**
   * Budget for one findPanoNear() lookup, in ms. Generous, since a slow answer is still an answer; the point is that
   * a lookup which never settles can't hold up the sampler that issued it alongside dozens of others.
   * @type {number}
   */
  static FIND_PANO_TIMEOUT_MS = 10000;

  /**
   * Races a provider promise against a timeout so a lookup that never settles can't wedge a sampler. The underlying
   * request is left running (it may be a shared prefetch promise another caller is waiting on); only this caller
   * gives up. Underscore-prefixed rather than #private so subclasses can use it.
   * @template T
   * @param {Promise<T>} promise - The provider call.
   * @param {number} ms - How long to wait before giving up.
   * @param {string} what - Names the operation in the rejection message.
   * @returns {Promise<T>} Resolves/rejects with the promise, or rejects with a "Timed out" Error after `ms`, whose
   *     `name` is 'TimeoutError' so a caller can tell giving up apart from the provider's own rejection.
   * @protected
   */
  static _withTimeout(promise, ms, what) {
    let timer;
    return Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const timeout = new Error(`Timed out: ${what}`);
          timeout.name = 'TimeoutError';
          reject(timeout);
        }, ms);
      }),
    ]).finally(() => clearTimeout(timer));
  }

  /**
   * Downloads the provider's viewer code ahead of create(), so a viewer built later on a user action doesn't wait on
   * the network. Must not construct a viewer: for providers that bill per viewer instance (GSV), that is the whole
   * point of deferring create() (#5128). No-op by default; override in providers that load code on demand.
   * @returns {Promise<void>}
   */
  static async preloadLibrary() {}

  /**
   * Moves the current panorama to the specified panorama ID.
   *
   * How a rejection is typed is part of the contract, because callers decide from it whether to give up on whatever
   * needed the pano (#5581): a NoImageryError means the provider no longer has it; a PanoLoadTimeoutError means it
   * didn't load in time, or the network failed, and the provider did not say it is gone (it exists, or the check
   * couldn't be made), so trying again later is reasonable; anything else is a failure on a pano the provider still
   * has, of unknown cause. Only viewers that can check existence throw the second. A load superseded by a newer
   * setPano() may reject with the provider's own cancellation error, which says nothing about the pano.
   * @param {string} _panoId - The panorama ID to set.
   * @returns {Promise<PanoData>} The panorama data object.
   * @abstract
   */
  setPano(_panoId) {
    return Promise.reject(new Error('setPano(panoId) must be implemented by subclass'));
  }

  /**
   * Gets the panos that are linked to the current one, to be used with navigation arrows. Synchronous: every
   * provider records the links while the pano loads. Entries carry `lat`/`lng` only when the provider had the
   * destination's position in hand; getLinkedPanoPositions() fills in the rest.
   * @returns {Array<{panoId: string, heading: number, description?: string, lat?: number, lng?: number}>}
   * @abstract
   */
  getLinkedPanos() {
    throw new Error('getLinkedPanos() must be implemented by subclass');
  }

  /**
   * Position of a pano the provider can identify by id, without moving to it. Explore's minimap uses it to place a
   * crumb at the destination of each on-pano arrow (#4669). Same contract as findPanoNear(): null when the provider
   * answered that it has no such pano, a rejection when it couldn't answer. The default resolves null; a provider
   * whose links already carry positions (Panoramax) needs no override.
   * @param {string} _panoId - The provider's id for the pano.
   * @returns {Promise<?{lat: number, lng: number, rawLat?: number, rawLng?: number}>} With the raw GPS fix where that
   *     is a separate one, as findPanoNear() gives it.
   */
  lookupPanoPosition(_panoId) {
    return Promise.resolve(null);
  }

  /**
   * The current pano's links, each with its destination's position: what the minimap needs to draw a crumb per
   * on-pano arrow. Links the provider positioned itself pass through; the rest are resolved with
   * lookupPanoPosition() in parallel (a pano has a handful of links). A link whose position can't be found is left
   * out rather than failing the lot: a missing crumb is the safe failure, and its arrow still works.
   * @returns {Promise<Array<{panoId: string, heading: number, lat: number, lng: number}>>}
   */
  async getLinkedPanoPositions() {
    const links = this.getLinkedPanos();
    const positioned = await Promise.all(links.map(async (link) => {
      if (Number.isFinite(link.lat) && Number.isFinite(link.lng)) return link;
      try {
        const position = await PanoViewer._withTimeout(
          this.lookupPanoPosition(link.panoId), PanoViewer.FIND_PANO_TIMEOUT_MS, `position of pano ${link.panoId}`,
        );
        return position ? { ...link, ...position } : null;
      } catch (err) {
        console.warn(`Could not position linked pano ${link.panoId}:`, err);
        return null;
      }
    }));
    return /** @type {Array<{panoId: string, heading: number, lat: number, lng: number}>} */ (
      positioned.filter(Boolean)
    );
  }

  /**
   * Gets the current point of view (POV) of the panorama.
   * @returns {{heading: number, pitch: number, zoom: number}} The current POV.
   * @abstract
   */
  getPov() {
    throw new Error('getPov() must be implemented by subclass');
  }

  /**
   * The frame getPov() measures in, when it is the image's own rather than the world's. A viewer whose pov is a spot
   * on the image (pitch 0 = the image's middle row) reports the camera's pose here, so something placed from a real
   * direction, like a point on the ground (#6212), can be turned into the image's frame; the image may not be level.
   * Null, as here, means the pov is already level: pitch 0 is the horizon.
   * @returns {?{rotation: number[], cameraHeading: number}} OpenSfM's world→camera axis-angle rotation (world =
   *   east/north/up, camera = x right, y down, z forward) and the compass heading of the image's middle column.
   */
  getPovFrame() {
    return null;
  }

  /**
   * Sets the camera view to the specified heading, pitch, and zoom.
   *
   * @param {object} _pov - Object containing the desired heading, pitch, and zoom
   * @param {number} _pov.heading - Desired heading in degrees (0-360, where 0 is true north)
   * @param {number} _pov.pitch - Desired pitch in degrees (-90 to 90, where 0 is horizontal)
   * @param {number} _pov.zoom - Desired zoom (1, 2, or 3)
   * @returns {void}
   * @abstract
   */
  setPov(_pov) {
    throw new Error('setPov() must be implemented by subclass');
  }

  /**
   * Hides the navigation arrows in the panorama viewer.
   * @returns {void}
   * @abstract
   */
  hideNavigationArrows() {
    throw new Error('hideNavigationArrows() must be implemented by subclass');
  }

  /**
   * Shows the navigation arrows in the panorama viewer.
   * @returns {void}
   * @abstract
   */
  showNavigationArrows() {
    throw new Error('showNavigationArrows() must be implemented by subclass');
  }

  /**
   * Notifies the viewer that its container has been resized. Call this after any layout change that affects the
   * container's dimensions so the viewer can re-measure and re-render at the correct size.
   * No-op by default; override in subclasses that support a resize API.
   * @returns {void}
   */
  resize() {}

  /**
   * Forces the viewer to redraw the frame it is already showing. Call it alongside resize() after a layout change:
   * re-measuring tells a viewer what size to draw at, this tells it to draw.
   *
   * No-op by default, because only a provider with a repaint bug needs one — GSV does (#2468), and the workaround
   * belongs with the provider rather than in every page that resizes a pano.
   * @returns {void}
   */
  repaint() {}

  /**
   * Reports a POV change once the frame that reflects a new container size has rendered. Subclasses without a
   * camera event to hang it on call it from resize() (Infra3D, Panoramax; Mapillary listens to its render camera
   * instead): a viewer whose camera keeps its vertical field of view changes the horizontal one, and with it the
   * zoom getPov() reports, on every resize, and its SDK applies the new size in its own render loop, a frame after
   * resize() returns. A page that redrew its labels as soon as resize() returned kept the old projection until the
   * next pan moved them (#5085). Two frames: the SDK's, then ours.
   * @returns {void}
   */
  _firePovChangedAfterResize() {
    requestAnimationFrame(() => requestAnimationFrame(() => {
      for (const listener of this.povChangedListeners) listener();
    }));
  }

  /**
   * Adds an event listener for the specified event type.
   * @param {string} event - One of ['pano_changed', 'pov_changed', 'diagnostic']
   * @param {Function} handler - The function to call when the event occurs; a 'diagnostic' one gets `(name, details)`.
   * @returns {void}
   */
  addListener(event, handler) {
    if (event === 'pano_changed') {
      this.panoChangedListeners.push(handler);
    } else if (event === 'pov_changed') {
      this.povChangedListeners.push(handler);
    } else if (event === 'diagnostic') {
      this.diagnosticListeners.push(
        /** @type {(name: string, details: Record<string, string>) => void} */ (handler),
      );
    }
  }

  /**
   * Removes an event listener for the specified event type.
   * @param {string} event - One of ['pano_changed', 'pov_changed', 'diagnostic']
   * @param {Function} handler - The function to call when the event occurs.
   * @returns {void}
   */
  removeListener(event, handler) {
    if (event === 'pano_changed') {
      this.panoChangedListeners = this.panoChangedListeners.filter((func) => func !== handler);
    } else if (event === 'pov_changed') {
      this.povChangedListeners = this.povChangedListeners.filter((func) => func !== handler);
    } else if (event === 'diagnostic') {
      this.diagnosticListeners = this.diagnosticListeners.filter((func) => func !== handler);
    }
  }
}
