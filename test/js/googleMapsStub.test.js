/**
 * Pins the contract of test/e2e/fixtures/google-maps-stub.js, the fake `google.maps` the browser suite loads in
 * place of Google's API (#5129).
 *
 * The browser suite only shows that the app runs against the stub; it can't show that the stub behaves like the
 * API in the ways the app depends on — the loader hand-off, event ordering, and the pano contract that decides which
 * imagery path Validate takes. A stub that drifted from the API in one of those would let the suite pass on
 * behaviour production never sees, which is exactly the failure a fake invites. So each of those is a test here.
 *
 * The stub is a browser IIFE that reads its callback name from `document.currentScript.src`, so installing it means
 * pointing that at a loader-shaped URL before the load.
 */

import { loadModules } from './loader.js';

const LOADER_URL = 'https://maps.googleapis.com/maps/api/js?key=DUMMY&v=weekly&callback=google.maps.__ib__';

/**
 * Loads the stub as the app's inline loader would have.
 * @param {{options?: object, url?: string, callback?: Function}} [p] `options` becomes `window.googleMapsStubOptions`
 *   (the init-script knob), `url` the script's `src`, `callback` the loader's resolver parked at `google.maps.__ib__`.
 * @returns {{maps: object, callback: Function}} The installed namespace and the resolver.
 */
async function install({ options, url = LOADER_URL, callback = vi.fn() } = {}) {
  if (options) window.googleMapsStubOptions = options;
  // The loader's state when the script lands: the namespace exists and holds only the parked resolver.
  window.google = { maps: { __ib__: callback } };
  const script = document.createElement('script');
  script.src = url;
  Object.defineProperty(document, 'currentScript', { value: script, configurable: true });
  await loadModules('test/e2e/fixtures/google-maps-stub.js');
  return { maps: window.google.maps, callback };
}

/** Settles every `setTimeout(0)` the stub scheduled, plus the promise reactions behind them. */
async function flush() {
  vi.runOnlyPendingTimers();
  await Promise.resolve();
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  delete window.google;
  delete window.googleMapsStubOptions;
  delete document.currentScript;
});

describe('loader hand-off', () => {
  test('installs importLibrary and the stub marker before releasing the loader', async () => {
    const seen = {};
    const callback = vi.fn(() => {
      seen.importLibrary = typeof window.google.maps.importLibrary;
      seen.version = window.google.maps.version;
    });
    await install({ callback });
    expect(callback).toHaveBeenCalledTimes(1);
    expect(seen).toEqual({ importLibrary: 'function', version: 'stub' });
  });

  test('tolerates a script URL with no callback', async () => {
    await expect(install({ url: 'https://maps.googleapis.com/maps/api/js', callback: undefined }))
      .resolves.toBeDefined();
    expect(window.google.maps.version).toBe('stub');
  });

  test('importLibrary resolves the two libraries the app imports and rejects any other', async () => {
    const { maps } = await install();
    await expect(maps.importLibrary('core')).resolves.toMatchObject({ LatLng: expect.any(Function) });
    await expect(maps.importLibrary('streetView')).resolves.toMatchObject({
      StreetViewPanorama: expect.any(Function), StreetViewService: expect.any(Function),
    });
    // The minimap is MapLibre (#5429): an app change that reaches for a Google map again must fail here, not bill.
    await expect(maps.importLibrary('maps')).rejects.toThrow('no library "maps"');
    await expect(maps.importLibrary('marker')).rejects.toThrow('no library "marker"');
    await expect(maps.importLibrary('places')).rejects.toThrow('no library "places"');
  });

  test('reads its options from the init-script global and exposes what it read', async () => {
    expect((await install()).maps.__stub.options).toEqual({ serveAnyPano: false, panos: [], emptyAreas: [] });
    delete window.google;
    expect((await install({ options: { serveAnyPano: true } })).maps.__stub.options)
      .toEqual({ serveAnyPano: true, panos: [], emptyAreas: [] });
  });
});

describe('events', () => {
  test('addListener / trigger / removeListener on any object', async () => {
    const { maps } = await install();
    const target = {};
    const fn = vi.fn();
    const handle = maps.event.addListener(target, 'ping', fn);
    maps.event.trigger(target, 'ping', 1, 2);
    expect(fn).toHaveBeenCalledWith(1, 2);
    maps.event.removeListener(handle);
    maps.event.trigger(target, 'ping');
    expect(fn).toHaveBeenCalledTimes(1);
    expect(() => maps.event.removeListener(undefined)).not.toThrow();
  });

  test('addListenerOnce fires once, even when other listeners share the event', async () => {
    const { maps } = await install();
    const target = {};
    const once = vi.fn();
    const always = vi.fn();
    maps.event.addListenerOnce(target, 'idle', once);
    maps.event.addListener(target, 'idle', always);
    maps.event.trigger(target, 'idle');
    maps.event.trigger(target, 'idle');
    expect(once).toHaveBeenCalledTimes(1);
    expect(always).toHaveBeenCalledTimes(2);
  });

  test('MVCObject.set stores the value and fires <key>_changed on the next macrotask', async () => {
    const { maps } = await install();
    const obj = new maps.MVCObject();
    const fn = vi.fn();
    obj.addListener('linksControl_changed', fn);
    obj.set('linksControl', false);
    expect(obj.get('linksControl')).toBe(false);
    expect(fn).not.toHaveBeenCalled();
    await flush();
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe('geometry', () => {
  test('LatLng takes numbers or a literal and answers through methods', async () => {
    const { maps } = await install();
    const a = new maps.LatLng(47.6, -122.3);
    const b = new maps.LatLng({ lat: '47.6', lng: '-122.3' });
    expect([a.lat(), a.lng()]).toEqual([47.6, -122.3]);
    expect(b.toJSON()).toEqual({ lat: 47.6, lng: -122.3 });
  });
});

describe('StreetViewService', () => {
  test('a location search mints a pano at the point, stably, and the id is then known', async () => {
    const { maps } = await install();
    const service = new maps.StreetViewService();
    const first = service.getPanorama({ location: { lat: 47.6, lng: -122.3 }, radius: 50 });
    await flush();
    const { data } = await first;
    expect(data.location.latLng.lat()).toBe(47.6);
    expect(data.tiles.worldSize.width).toBeGreaterThan(0);
    const again = service.getPanorama({ location: new maps.LatLng(47.6, -122.3) });
    await flush();
    expect((await again).data.location.pano).toBe(data.location.pano);
    const byId = service.getPanorama({ pano: data.location.pano });
    await flush();
    expect((await byId).data).toBe(data);
    expect(maps.__stub.panos.has(data.location.pano)).toBe(true);
  });

  test('an id nobody has seen is ZERO_RESULTS, in both the promise and the callback form', async () => {
    const { maps } = await install();
    const service = new maps.StreetViewService();
    const rejected = service.getPanorama({ pano: 'expired-pano' });
    rejected.catch(() => {}); // Observed below; this keeps the runner from reporting it as unhandled meanwhile.
    await flush();
    await expect(rejected).rejects.toMatchObject({ code: 'ZERO_RESULTS' });
    const callback = vi.fn();
    service.getPanorama({ pano: 'expired-pano' }, callback).catch(() => {});
    await flush();
    await flush();
    expect(callback).toHaveBeenCalledWith(null, 'ZERO_RESULTS');
    expect(maps.__stub.panos.has('expired-pano')).toBe(false);
  });

  test('an empty request is ZERO_RESULTS too', async () => {
    const { maps } = await install();
    const rejected = new maps.StreetViewService().getPanorama({});
    rejected.catch(() => {});
    await flush();
    await expect(rejected).rejects.toMatchObject({ code: 'ZERO_RESULTS' });
  });

  test('serveAnyPano resolves an unseen id at null island instead', async () => {
    const { maps } = await install({ options: { serveAnyPano: true } });
    const service = new maps.StreetViewService();
    const callback = vi.fn();
    const resolved = service.getPanorama({ pano: 'retired-but-served' }, callback);
    await flush();
    const { data } = await resolved;
    expect(data.location.pano).toBe('retired-but-served');
    expect(data.location.latLng.toJSON()).toEqual({ lat: 0, lng: 0 });
    await flush();
    expect(callback).toHaveBeenCalledWith(data, 'OK');
  });

  describe('on a scripted street', () => {
    // Two panos about 11 m apart, linked both ways, with imagery-free ground about 55 m north of the first.
    const options = {
      panos: [
        { pano: 'west', lat: 47.6, lng: -122.3, links: [{ pano: 'east', heading: 90 }] },
        { pano: 'east', lat: 47.6, lng: -122.29985, links: [{ pano: 'west', heading: 270 }] },
      ],
      emptyAreas: [{ lat: 47.6005, lng: -122.3, radius: 20 }],
    };
    /** The search for a pano near a point, settled. */
    const search = async (maps, lat, lng, radius) => {
      const reply = new maps.StreetViewService().getPanorama({ location: { lat, lng }, radius });
      reply.catch(() => {});
      await flush();
      return reply;
    };

    test('a scripted pano is known from the start, links and all', async () => {
      const { maps } = await install({ options });
      const byId = new maps.StreetViewService().getPanorama({ pano: 'west' });
      await flush();
      const { data } = await byId;
      expect(data.location.latLng.toJSON()).toEqual({ lat: 47.6, lng: -122.3 });
      expect(data.links).toEqual([{ pano: 'east', heading: 90, description: 'stub street' }]);
    });

    test('a search answers the nearest scripted pano within the radius it asked for', async () => {
      const { maps } = await install({ options });
      // About 8 m east of 'east' and 19 m east of 'west'.
      expect((await search(maps, 47.6, -122.29975, 25)).data.location.pano).toBe('east');
      expect((await search(maps, 47.6, -122.29998, 25)).data.location.pano).toBe('west');
    });

    test('a search in an empty area that reaches no scripted pano is ZERO_RESULTS', async () => {
      const { maps } = await install({ options });
      await expect(search(maps, 47.6005, -122.3, 25)).rejects.toMatchObject({ code: 'ZERO_RESULTS' });
      // The same point with a radius that reaches the street finds the pano there.
      expect((await search(maps, 47.6005, -122.3, 60)).data.location.pano).toBe('west');
    });

    test('a search anywhere else still finds a pano on the spot', async () => {
      const { maps } = await install({ options });
      const { data } = await search(maps, 47.61, -122.3, 25);
      expect(data.location.latLng.toJSON()).toEqual({ lat: 47.61, lng: -122.3 });
      expect(data.links).toEqual([]);
    });
  });
});

describe('StreetViewPanorama', () => {
  /** Listens for every event GsvViewer waits on and records the order they arrive in. */
  function recordEvents(pano) {
    const order = [];
    for (const name of ['pano_changed', 'position_changed', 'links_changed', 'status_changed', 'pov_changed']) {
      pano.addListener(name, () => order.push(name));
    }
    return order;
  }

  test('counts every panorama constructed, as Google bills them', async () => {
    const { maps } = await install();
    expect(maps.__stub.panoramasBuilt).toBe(0);
    new maps.StreetViewPanorama(document.createElement('div'));
    new maps.StreetViewPanorama(document.createElement('div'));
    expect(maps.__stub.panoramasBuilt).toBe(2);
  });

  test('setPano on a known id moves there and fires the load events in order', async () => {
    const { maps } = await install();
    const el = document.createElement('div');
    const pano = new maps.StreetViewPanorama(el, { pov: { heading: 90, pitch: 5 } });
    expect(el.dataset.googleMapsStub).toBe('streetview');
    const service = new maps.StreetViewService();
    const search = service.getPanorama({ location: { lat: 47.6, lng: -122.3 } });
    await flush();
    const id = (await search).data.location.pano;
    const order = recordEvents(pano);
    pano.setPano(id);
    expect(order).toEqual([]);
    await flush();
    expect(order).toEqual(['pano_changed', 'position_changed', 'links_changed', 'status_changed']);
    expect(pano.pano).toBe(id);
    expect(pano.getPano()).toBe(id);
    expect(pano.getPosition().toJSON()).toEqual({ lat: 47.6, lng: -122.3 });
    expect(pano.getStatus()).toBe('OK');
    expect(pano.getPov()).toEqual({ heading: 90, pitch: 5, zoom: 1 });
  });

  test('setPano on an unknown id reports ZERO_RESULTS without moving', async () => {
    const { maps } = await install();
    const pano = new maps.StreetViewPanorama(document.createElement('div'));
    const order = recordEvents(pano);
    pano.setPano('expired-pano');
    await flush();
    expect(order).toEqual(['status_changed']);
    expect(pano.getStatus()).toBe('ZERO_RESULTS');
    expect(pano.getPano()).toBeNull();
    expect(pano.getPosition()).toBeNull();
  });

  test('a registered pano provider answers for its ids, ahead of the fake world', async () => {
    const { maps } = await install();
    const pano = new maps.StreetViewPanorama(document.createElement('div'));
    const provider = vi.fn((id) => (
      id === 'tutorial' ? { location: { pano: id, latLng: { lat: 38.94, lng: -77.07 } }, links: [] } : null
    ));
    pano.registerPanoProvider(provider);
    pano.setPano('tutorial');
    await flush();
    expect(provider).toHaveBeenCalledWith('tutorial');
    expect(pano.getPosition().toJSON()).toEqual({ lat: 38.94, lng: -77.07 });
    pano.setPano('not-a-tutorial-pano');
    await flush();
    expect(pano.getStatus()).toBe('ZERO_RESULTS');
    expect(pano.getPano()).toBe('tutorial');
  });

  test('a pano given to the constructor loads after a provider registered right after construction', async () => {
    const { maps } = await install({ options: { serveAnyPano: true } });
    const pano = new maps.StreetViewPanorama(document.createElement('div'), { pano: 'tutorial' });
    pano.registerPanoProvider((id) => (
      id === 'tutorial' ? { location: { pano: id, latLng: { lat: 38.94, lng: -77.07 } } } : null
    ));
    expect(pano.getPano()).toBeNull();
    await flush();
    await flush();
    expect(pano.getPosition().toJSON()).toEqual({ lat: 38.94, lng: -77.07 });
    // Had the constructor resolved synchronously, serveAnyPano would have minted 'tutorial' at null island here.
    expect(maps.__stub.panos.has('tutorial')).toBe(false);
  });

  test('setPov merges into the current view and fires pov_changed; set() drives the MVC properties', async () => {
    const { maps } = await install();
    const pano = new maps.StreetViewPanorama(document.createElement('div'));
    const order = recordEvents(pano);
    pano.setPov({ heading: 180 });
    pano.set('linksControl', false);
    await flush();
    expect(pano.getPov()).toEqual({ heading: 180, pitch: 0, zoom: 1 });
    expect(order).toEqual(['pov_changed']);
    expect(pano.get('linksControl')).toBe(false);
  });
});
