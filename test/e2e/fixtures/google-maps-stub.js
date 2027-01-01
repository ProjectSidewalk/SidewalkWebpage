/**
 * A stand-in for the Google Maps JavaScript API, served to the browser suite in place of
 * https://maps.googleapis.com/maps/api/js so that no test ever reaches Google (issue #5129).
 *
 * Why it exists: Google bills the "Dynamic Street View" SKU per `new google.maps.StreetViewPanorama(...)`, tiles or
 * no tiles. Explore's tutorial pano and the label-detail popup that /labelMap, /gallery, /dashboard and /stories
 * build at page load each fire one, so a run of the smoke suite against the real API was ~20 billable events — and
 * the suite's job is to catch *our* runtime errors, not Google's. With this file routed in, the CI project needs no
 * key at all and the suite is deterministic offline.
 *
 * What it implements: only the surface `frontend/js` touches, so a member found here is known to be load-bearing and
 * a new Google call in the app fails here first rather than "working" against a fake the real API doesn't match.
 * The inventory is `grep -rn 'google\.maps\.' frontend/js app/views` plus the members destructured
 * from `importLibrary()` and the methods called on what those return (`gsvPano.*`); re-run it before adding
 * anything. Events arrive on the next macrotask, as the real API's do. Nothing renders; the panorama mounts an
 * empty, labelled `<div>`.
 *
 * Pano contract — the same as Google's: a `location` search always finds a pano; a `pano` lookup succeeds only for
 * an id this stub has seen (minted by a search, or vouched for by the panorama's registered provider), and any other
 * id answers `ZERO_RESULTS` the way an expired pano does in production. That lets the server's own expiry verdict
 * drive the app's fallback chain (Pannellum + committed backups) on the CI seed, whose panoramas are all expired. A
 * spec that wants the provider to answer instead sets `window.googleMapsStubOptions = { serveAnyPano: true }`
 * before the page loads (fixtures.js exports `serveAnyPano(context)`), and every id resolves the way Google keeps
 * serving panoramas our metadata check has retired — which a page that trusts the flag (Validate, #5561) must
 * ignore, and a page that asks the provider first renders through the primary viewer.
 *
 * A scripted street, the one place a search can miss, for a spec that needs imagery of a known shape. In the same
 * options, `panos` (`{pano, lat, lng, links: [{pano, heading}]}`) exist from the start, and a location search answers
 * the nearest one within the radius it asked for; in `emptyAreas` (`{lat, lng, radius}`, meters) a search that reaches
 * none of them is `ZERO_RESULTS`. fixtures.js exports `scriptStreetImagery(context, options)`.
 *
 * Contract with the app's inline loader (app/views/common/main.scala.html): that snippet appends this script with
 * `?callback=google.maps.__ib__`, then re-invokes `google.maps.importLibrary(name)` expecting the loaded script to
 * have replaced it — so this file installs its own `importLibrary` *before* calling the callback.
 *
 * This is plain browser JS served as a string by test/e2e/fixtures.js (stubGoogleMaps); it is not a module.
 * test/js/googleMapsStub.test.js pins the contract above.
 */
(() => {
  'use strict';
  const google = (window.google = window.google || {});
  const maps = (google.maps = google.maps || {});
  const options = { serveAnyPano: false, panos: [], emptyAreas: [], ...(window.googleMapsStubOptions || {}) };

  // ── Events ──────────────────────────────────────────────────────────────────────────────────────────────────────
  // Listeners are stored per target object in a WeakMap so plain objects (and DOM nodes) can be targets too.
  const listeners = new WeakMap();
  const listenersFor = (target) => {
    if (!listeners.has(target)) listeners.set(target, new Map());
    return listeners.get(target);
  };
  /** A listener handle in the shape google.maps.event.removeListener() accepts. */
  class MapsEventListener {
    constructor(target, name, fn) {
      this.target = target;
      this.name = name;
      this.fn = fn;
    }
    remove() {
      const byName = listenersFor(this.target).get(this.name);
      if (byName) byName.delete(this.fn);
    }
  }
  const event = {
    addListener(target, name, fn) {
      const byName = listenersFor(target);
      if (!byName.has(name)) byName.set(name, new Set());
      byName.get(name).add(fn);
      return new MapsEventListener(target, name, fn);
    },
    addListenerOnce(target, name, fn) {
      const handle = event.addListener(target, name, (...args) => {
        handle.remove();
        fn(...args);
      });
      return handle;
    },
    removeListener(handle) {
      if (handle && typeof handle.remove === 'function') handle.remove();
    },
    trigger(target, name, ...args) {
      const byName = listenersFor(target).get(name);
      // Copied first so a listener that removes itself (addListenerOnce) doesn't disturb the iteration.
      if (byName) for (const fn of [...byName]) fn(...args);
    },
  };
  /** Fires events on the next macrotask, in order, the way the real API's state events arrive after a call returns. */
  const emitAsync = (target, ...names) => setTimeout(() => names.forEach((name) => event.trigger(target, name)), 0);

  /** Base class with the get/set/addListener trio every Maps object exposes. */
  class MVCObject {
    #values = new Map();
    get(key) {
      return this.#values.get(key);
    }
    set(key, value) {
      this.#values.set(key, value);
      emitAsync(this, `${key}_changed`);
    }
    addListener(name, fn) {
      return event.addListener(this, name, fn);
    }
  }

  // ── Geometry ────────────────────────────────────────────────────────────────────────────────────────────────────
  /** Accepts a LatLng or a `{lat, lng}` literal, the two forms every Maps constructor takes. */
  const toLatLngLiteral = (v) => (v instanceof LatLng ? { lat: v.lat(), lng: v.lng() } : { lat: +v.lat, lng: +v.lng });
  /** `lat()`/`lng()` are methods, as on the real one — the shape GsvViewer's pano-data packaging reads. */
  class LatLng {
    #lat;
    #lng;
    constructor(lat, lng) {
      const lit = typeof lat === 'object' ? toLatLngLiteral(lat) : { lat: +lat, lng: +lng };
      this.#lat = lit.lat;
      this.#lng = lit.lng;
    }
    lat() {
      return this.#lat;
    }
    lng() {
      return this.#lng;
    }
    toJSON() {
      return { lat: this.#lat, lng: this.#lng };
    }
  }
  /** Pixel dimensions, as in GsvViewer's tutorial pano data. */
  class Size {
    constructor(width, height) {
      this.width = width;
      this.height = height;
    }
  }

  // ── Street View ─────────────────────────────────────────────────────────────────────────────────────────────────
  /** Mounts a labelled placeholder so tests (and humans looking at a trace) can see where a widget went. */
  const mount = (el, kind) => {
    if (!el) return el;
    el.dataset.googleMapsStub = kind;
    el.innerHTML = '<div style="width:100%;height:100%;background:#e5e3df" aria-hidden="true"></div>';
    return el;
  };
  const StreetViewStatus = { OK: 'OK', ZERO_RESULTS: 'ZERO_RESULTS', UNKNOWN_ERROR: 'UNKNOWN_ERROR' };
  const StreetViewSource = { DEFAULT: 'default', OUTDOOR: 'outdoor', GOOGLE: 'google' };

  /**
   * Everything a location search has minted, keyed by an id derived from the point so the same search finds the
   * same pano and a later lookup by that id succeeds. Under `serveAnyPano` an unseen id is minted at null island.
   */
  const panoRegistry = new Map();
  const mintPanoData = (latLng, id = `stub-pano-${latLng.lat().toFixed(5)}-${latLng.lng().toFixed(5)}`) => {
    if (!panoRegistry.has(id)) {
      panoRegistry.set(id, {
        location: { pano: id, latLng, description: 'stub street', shortDescription: 'stub street' },
        links: [],
        imageDate: '2020-01',
        copyright: 'Imagery (c) google-maps-stub',
        tiles: {
          tileSize: new Size(512, 256),
          worldSize: new Size(1024, 512),
          centerHeading: 0,
          originHeading: 0,
          originPitch: 0,
          getTileUrl: () => 'data:image/gif;base64,R0lGODlhAQABAAAAACw=',
        },
        time: [],
      });
    }
    return panoRegistry.get(id);
  };
  const lookupPano = (id) => (
    panoRegistry.get(id) || (options.serveAnyPano ? mintPanoData(new LatLng(0, 0), id) : null)
  );
  const zeroResults = (what) => (
    Object.assign(new Error(`${what}: ZERO_RESULTS`), { code: StreetViewStatus.ZERO_RESULTS })
  );

  for (const { pano, lat, lng, links = [] } of options.panos) {
    mintPanoData(new LatLng(lat, lng), pano).links = links.map((link) => ({ description: 'stub street', ...link }));
  }
  /** Meters between two `{lat, lng}` literals, flat-earth: close enough at a street's scale. */
  const metersBetween = (a, b) => (
    Math.hypot((a.lng - b.lng) * 111320 * Math.cos((a.lat * Math.PI) / 180), (a.lat - b.lat) * 111320)
  );
  /**
   * What a location search finds: the nearest scripted pano in range, nothing in an empty area, else a pano on the
   * spot. The default radius is the real API's.
   */
  const searchLocation = (location, radius = 50) => {
    const at = toLatLngLiteral(location);
    const [nearest] = options.panos.filter((pano) => metersBetween(at, pano) <= radius)
      .sort((a, b) => metersBetween(at, a) - metersBetween(at, b));
    if (nearest) return panoRegistry.get(nearest.pano);
    if (options.emptyAreas.some((area) => metersBetween(at, area) <= area.radius)) return null;
    return mintPanoData(new LatLng(at));
  };

  /** Mirrors the promise form of the real API: resolves `{data}`, rejects with `{code}` on a miss. */
  class StreetViewService {
    getPanorama(request, callback) {
      const promise = new Promise((resolve, reject) => {
        setTimeout(() => {
          if (request.pano) {
            const data = lookupPano(request.pano);
            return data ? resolve({ data }) : reject(zeroResults(`pano ${request.pano}`));
          }
          if (request.location) {
            const data = searchLocation(request.location, request.radius);
            return data ? resolve({ data }) : reject(zeroResults('location search'));
          }
          reject(zeroResults('empty request'));
        }, 0);
      });
      if (callback) promise.then((r) => callback(r.data, StreetViewStatus.OK), (e) => callback(null, e.code));
      return promise;
    }
  }

  /**
   * A constructor-supplied pano loads on the next macrotask, as on the real widget, so a provider registered right
   * after construction (Google's own custom-panorama pattern) still gets to answer for it.
   */
  class StreetViewPanorama extends MVCObject {
    #pano = null;
    #pov;
    #position = null;
    #status = null;
    #provider = null;
    constructor(el, options = {}) {
      super();
      maps.__stub.panoramasBuilt += 1;
      mount(el, 'streetview');
      this.#pov = { heading: 0, pitch: 0, zoom: 1, ...(options.pov || {}) };
      if (options.pano) setTimeout(() => this.setPano(options.pano), 0);
    }
    /** The id property the real panorama exposes alongside getPano(). */
    get pano() {
      return this.#pano;
    }
    registerPanoProvider(provider) {
      this.#provider = provider;
    }
    setVisible() {}
    #lookup(panoId) {
      const custom = this.#provider ? this.#provider(panoId) : null;
      return custom || lookupPano(panoId);
    }
    /** Loads a pano and fires the events GsvViewer waits on; an id nobody vouches for is ZERO_RESULTS, and no move. */
    setPano(panoId) {
      const data = this.#lookup(panoId);
      if (!data) {
        this.#status = StreetViewStatus.ZERO_RESULTS;
        emitAsync(this, 'status_changed');
        return;
      }
      this.#pano = panoId;
      this.#position = new LatLng(data.location.latLng);
      this.#status = StreetViewStatus.OK;
      emitAsync(this, 'pano_changed', 'position_changed', 'links_changed', 'status_changed');
    }
    getPano() {
      return this.#pano;
    }
    getPosition() {
      return this.#position;
    }
    getStatus() {
      return this.#status;
    }
    getPov() {
      return { ...this.#pov };
    }
    setPov(pov) {
      this.#pov = { ...this.#pov, ...pov };
      emitAsync(this, 'pov_changed');
    }
  }

  // ── Namespace + loader hand-off ─────────────────────────────────────────────────────────────────────────────────
  const core = { event, LatLng, Size, MVCObject };
  const streetView = { StreetViewPanorama, StreetViewService, StreetViewStatus, StreetViewSource };
  const libraries = { core, streetView };

  Object.assign(maps, core, streetView, { version: 'stub' });
  maps.importLibrary = (name) => (
    libraries[name]
      ? Promise.resolve(libraries[name])
      : Promise.reject(new Error(`google-maps-stub: no library "${name}"`))
  );
  // Test-side introspection: the options this install read, what the fake service has minted so far, and how many
  // panoramas the page has constructed, each of which Google would bill.
  maps.__stub = { options, panos: panoRegistry, panoramasBuilt: 0 };

  // The loader passed its resolver as `callback=google.maps.__ib__`; calling it releases every pending importLibrary.
  const scriptUrl = document.currentScript?.src || 'https://maps.googleapis.com/maps/api/js';
  const callbackName = new URL(scriptUrl).searchParams.get('callback');
  const callback = callbackName ? callbackName.split('.').reduce((o, k) => (o ? o[k] : undefined), window) : null;
  if (typeof callback === 'function') callback();
})();
