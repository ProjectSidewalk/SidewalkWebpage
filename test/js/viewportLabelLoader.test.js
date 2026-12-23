/**
 * Tests for frontend/js/ps-map/ViewportLabelLoader.js (#5002): the viewport-scoped label feed's fetch policy —
 * padded-bbox construction and maxBounds clamping, the containment skip, moveend debouncing, the in-flight /
 * stale-response guards, the zoom floor, failure/retry recovery, and late-subscriber replay.
 *
 * The map is a four-method stub; no map library involved. Each feed request is a deferred the test settles by hand.
 */

import { loadModules, mockModule, useUtil } from './loader.js';

const DEBOUNCE_MS = 350;

/** @type {Array<{url: URL, resolve: Function, reject: Function}>} */
let fetches;

mockModule('frontend/js/ps-map/psMapUtilities.js', () => ({
  fetchLabelFeed: (url, { signal } = {}) => new Promise((resolve, reject) => {
    fetches.push({ url: new URL(url), resolve, reject });
    // The loader tells an abort from a failure by the AbortError name the real fetch rejects with.
    signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  }),
}));

/** A LngLatBounds-shaped stub. */
function bounds(w, s, e, n) {
  return { getWest: () => w, getSouth: () => s, getEast: () => e, getNorth: () => n };
}

/** The labels' extent, as geoBounds.js hands it over: `[[west, south], [east, north]]`. */
function box(w, s, e, n) {
  return [[w, s], [e, n]];
}

/** A map stub with just the surface the loader touches. Mutate `.view`/`.zoom` to move the camera. */
function stubMap({ zoom = 15, view = bounds(-0.1, -0.1, 0.1, 0.1), maxBounds = null } = {}) {
  const handlers = {};
  return {
    zoom,
    view,
    maxBounds,
    getZoom() { return this.zoom; },
    getBounds() { return this.view; },
    getMaxBounds() { return this.maxBounds; },
    on(event, handler) { (handlers[event] ??= []).push(handler); },
    off(event, handler) { handlers[event] = (handlers[event] ?? []).filter((h) => h !== handler); },
    fire(event) { [...(handlers[event] ?? [])].forEach((h) => h()); },
  };
}

/** Runs queued microtasks so awaited fetch results propagate under fake timers. */
async function flush() {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

/** Fires a moveend and lets the debounce elapse. */
async function settleMove(map) {
  map.fire('moveend');
  vi.advanceTimersByTime(DEBOUNCE_MS);
  await flush();
}

describe('ViewportLabelLoader', () => {
  let ViewportLabelLoader;

  beforeAll(async () => {
    ({ ViewportLabelLoader } = await loadModules('frontend/js/ps-map/ViewportLabelLoader.js'));
  });

  beforeEach(() => {
    vi.useFakeTimers();
    fetches = [];
  });

  afterEach(() => {
    useUtil();
  });

  /** Builds a started loader over the given map, collecting its emissions. */
  function build(map, options = {}) {
    const loader = new ViewportLabelLoader(map, 'http://localhost/labels/all',
      { floorApplies: () => false, ...options });
    const seen = { data: [], errors: [], states: [] };
    loader.onData((fc, meta) => seen.data.push({ fc, meta }));
    loader.onError((e) => seen.errors.push(e));
    loader.onStateChange((state) => seen.states.push(state));
    loader.start();
    return { loader, seen };
  }

  /** The bbox param of the nth request, as numbers. */
  const bboxOf = (n) => fetches[n].url.searchParams.get('bbox').split(',').map(Number);

  const FC = { type: 'FeatureCollection', features: [{ properties: { label_id: 1 } }] };

  test('first fetch requests the viewport padded by half its span per side', async () => {
    build(stubMap({ view: bounds(-0.1, -0.1, 0.1, 0.1) }));
    expect(fetches).toHaveLength(1);
    expect(bboxOf(0)).toEqual([-0.2, -0.2, 0.2, 0.2]);
  });

  test('padding is clamped to the map maxBounds, and page-level params survive on the URL', async () => {
    const map = stubMap({ view: bounds(-0.1, -0.1, 0.1, 0.1), maxBounds: bounds(-0.15, -0.12, 0.15, 0.12) });
    const loader = new ViewportLabelLoader(map, 'http://localhost/labels/all?regions=5',
      { floorApplies: () => false });
    loader.start();
    expect(bboxOf(0)).toEqual([-0.15, -0.12, 0.15, 0.12]);
    expect(fetches[0].url.searchParams.get('regions')).toBe('5');
  });

  // #5170: zoomed out past maxBounds the fetched bbox is the clamped box, which a raw viewport can never be
  // contained in — so every pan refetched a Seattle-sized feed while nothing on screen changed.
  test('a viewport wider than maxBounds is contained by the clamped bbox, so panning refetches nothing', async () => {
    const maxBounds = bounds(-0.15, -0.12, 0.15, 0.12);
    const map = stubMap({ view: bounds(-0.3, -0.2, 0.3, 0.2), maxBounds });
    const { seen } = build(map);
    expect(bboxOf(0)).toEqual([-0.15, -0.12, 0.15, 0.12]);
    fetches[0].resolve(FC);
    await flush();

    map.view = bounds(-0.28, -0.18, 0.32, 0.22); // Panned, but still showing everything inside maxBounds.
    await settleMove(map);
    expect(fetches).toHaveLength(1);
    expect(seen.states).toEqual(['loading', 'idle']);
  });

  // maxBounds edges rarely land on 5 decimals, and an edge pinned to them must not round out of containment.
  test('unrounded maxBounds edges still contain the view they clamped', async () => {
    const maxBounds = bounds(-0.150000004, -0.120000004, 0.150000004, 0.120000004);
    const map = stubMap({ view: bounds(-0.3, -0.2, 0.3, 0.2), maxBounds });
    build(map);
    expect(bboxOf(0)).toEqual([-0.15, -0.12, 0.15, 0.12]);
    fetches[0].resolve(FC);
    await flush();

    await settleMove(map);
    expect(fetches).toHaveLength(1);
  });

  // #5170: the maxBounds clamp alone can't give this — Seattle's are drawn 4° x 1°, ~20x the city — so
  // without the extent every pan refetched the entire feed.
  test('once a fetch covers the data extent, no later move fetches again', async () => {
    const map = stubMap({ view: bounds(-0.1, -0.1, 0.1, 0.1) });
    const { seen } = build(map, { dataBounds: box(-0.05, -0.05, 0.05, 0.05) });
    expect(bboxOf(0)).toEqual([-0.2, -0.2, 0.2, 0.2]);
    fetches[0].resolve(FC);
    await flush();

    map.view = bounds(0.5, 0.5, 0.7, 0.7); // Nowhere near the fetched bbox, but there's no data out there.
    await settleMove(map);
    expect(fetches).toHaveLength(1);
    expect(seen.states).toEqual(['loading', 'idle']);
  });

  test('a fetch that only partly covers the data extent still refetches on the next escape', async () => {
    const map = stubMap({ view: bounds(-0.1, -0.1, 0.1, 0.1) });
    build(map, { dataBounds: box(-0.5, -0.5, 0.5, 0.5) });
    fetches[0].resolve(FC);
    await flush();

    map.view = bounds(0.3, 0.3, 0.5, 0.5);
    await settleMove(map);
    expect(fetches).toHaveLength(2);
  });

  // Labels sit slightly outside their region polygons, so the extent is covered only with slack.
  test('the data extent must be covered with its margin before fetching stops', async () => {
    const map = stubMap({ view: bounds(-0.1, -0.1, 0.1, 0.1) });
    build(map, { dataBounds: box(-0.195, -0.195, 0.195, 0.195) }); // Inside the bbox, but by < 0.01.
    fetches[0].resolve(FC);
    await flush();

    map.view = bounds(0.15, 0.15, 0.35, 0.35);
    await settleMove(map);
    expect(fetches).toHaveLength(2);
  });

  // A shared link opens zoomed in, so the first fetch is a few blocks; zooming back out to the city buys the
  // whole feed once, and from there the map is free to move.
  test('zooming out from a deep link buys the whole feed once, then moves are free', async () => {
    const map = stubMap({ view: bounds(-0.001, -0.001, 0.001, 0.001) });
    const { seen } = build(map, { dataBounds: box(-0.05, -0.05, 0.05, 0.05) });
    fetches[0].resolve(FC);
    await flush();

    map.view = bounds(-0.1, -0.1, 0.1, 0.1); // Zoomed out to the whole city.
    await settleMove(map);
    expect(fetches).toHaveLength(2);
    fetches[1].resolve(FC);
    await flush();

    map.view = bounds(-0.06, -0.06, 0.04, 0.04);
    await settleMove(map);
    map.view = bounds(0.5, 0.5, 0.7, 0.7);
    await settleMove(map);
    expect(fetches).toHaveLength(2);
    expect(seen.states).toEqual(['loading', 'idle', 'loading', 'idle']);
  });

  // A city whose maxBounds hug it can't be fetched past them, so the extent's slack must not push the
  // coverage target outside what any fetch could reach.
  test('the coverage target is held inside maxBounds', async () => {
    const cityBounds = bounds(-0.15, -0.12, 0.15, 0.12);
    const map = stubMap({ view: bounds(-0.3, -0.2, 0.3, 0.2), maxBounds: cityBounds });
    build(map, { dataBounds: box(-0.15, -0.12, 0.15, 0.12) });
    fetches[0].resolve(FC);
    await flush();

    map.view = bounds(-0.1, -0.1, 0.1, 0.1);
    await settleMove(map);
    expect(fetches).toHaveLength(1);
  });

  test('a retry after the extent was covered fetches again', async () => {
    const map = stubMap({ view: bounds(-0.1, -0.1, 0.1, 0.1) });
    const { loader } = build(map, { dataBounds: box(-0.05, -0.05, 0.05, 0.05) });
    fetches[0].resolve(FC);
    await flush();

    loader.refetch();
    expect(fetches).toHaveLength(2);
  });

  test('a move that stays inside the fetched bbox fetches nothing; escaping it fetches once', async () => {
    const map = stubMap({ view: bounds(-0.1, -0.1, 0.1, 0.1) });
    const { seen } = build(map);
    fetches[0].resolve(FC);
    await flush();
    expect(seen.data).toHaveLength(1);

    map.view = bounds(-0.15, -0.15, 0.05, 0.05); // Still inside the padded (-0.2..0.2) box.
    await settleMove(map);
    expect(fetches).toHaveLength(1);

    map.view = bounds(0.15, 0.15, 0.35, 0.35); // East/north edge escapes.
    await settleMove(map);
    expect(fetches).toHaveLength(2);
    expect(bboxOf(1)).toEqual([0.05, 0.05, 0.45, 0.45]);
  });

  test('a burst of movends debounces into one evaluation', async () => {
    const map = stubMap();
    build(map);
    fetches[0].resolve(FC);
    await flush();

    map.view = bounds(1, 1, 1.2, 1.2);
    map.fire('moveend');
    vi.advanceTimersByTime(100);
    map.fire('moveend');
    vi.advanceTimersByTime(100);
    map.fire('moveend');
    vi.advanceTimersByTime(DEBOUNCE_MS);
    await flush();
    expect(fetches).toHaveLength(2);
  });

  test('a move during an in-flight fetch queues exactly one follow-up against the newest viewport', async () => {
    const map = stubMap({ view: bounds(0, 0, 0.1, 0.1) });
    const { seen } = build(map);
    expect(fetches).toHaveLength(1);

    map.view = bounds(1, 1, 1.1, 1.1);
    await settleMove(map); // Busy: queues, doesn't fetch.
    map.view = bounds(2, 2, 2.1, 2.1);
    await settleMove(map); // Still busy: the single queued follow-up must use this newer viewport.
    expect(fetches).toHaveLength(1);

    fetches[0].resolve(FC);
    await flush();
    expect(fetches).toHaveLength(2);
    expect(bboxOf(1)).toEqual([1.95, 1.95, 2.15, 2.15]);
    fetches[1].resolve(FC);
    await flush();
    expect(seen.data).toHaveLength(2);
  });

  test('below the zoom floor: one empty emission, a belowFloor state, and no network', async () => {
    const map = stubMap({ zoom: 10 });
    const { seen } = build(map, { floorApplies: () => true, minFetchZoom: 13 });
    expect(fetches).toHaveLength(0);
    expect(seen.data).toHaveLength(1);
    expect(seen.data[0].fc.features).toEqual([]);
    expect(seen.states).toEqual(['belowFloor']);

    await settleMove(map); // Panning around below the floor stays silent.
    expect(fetches).toHaveLength(0);
    expect(seen.data).toHaveLength(1);
  });

  test('crossing back above the floor always refetches, even into the same viewport', async () => {
    const map = stubMap({ zoom: 15 });
    const { seen } = build(map, { floorApplies: () => true, minFetchZoom: 13 });
    fetches[0].resolve(FC);
    await flush();

    map.zoom = 10; // The floor clears the layers...
    await settleMove(map);
    expect(seen.data).toHaveLength(2);
    expect(seen.data[1].fc.features).toEqual([]);

    map.zoom = 15; // ...so returning must refill them: containment can't skip this fetch.
    await settleMove(map);
    expect(fetches).toHaveLength(2);
    fetches[1].resolve(FC);
    await flush();
    expect(seen.data).toHaveLength(3);
    expect(seen.states).toEqual(['loading', 'idle', 'belowFloor', 'loading', 'idle']);
  });

  test('entering the floor aborts an in-flight fetch, whose response then never applies', async () => {
    const map = stubMap({ zoom: 15 });
    const { seen } = build(map, { floorApplies: () => true, minFetchZoom: 13 });
    expect(fetches).toHaveLength(1);

    map.zoom = 10;
    await settleMove(map);
    await flush();
    // Only the floor's empty collection was emitted; the aborted request contributed nothing.
    expect(seen.data).toHaveLength(1);
    expect(seen.data[0].fc.features).toEqual([]);
    expect(seen.errors).toHaveLength(0);
  });

  test('the floor is inert where floorApplies says so', async () => {
    const map = stubMap({ zoom: 8 });
    build(map, { floorApplies: () => false, minFetchZoom: 13 });
    expect(fetches).toHaveLength(1);
  });

  test('a failed fetch emits an error, stores nothing, and refetch() recovers', async () => {
    const map = stubMap();
    const { loader, seen } = build(map);
    fetches[0].reject(new Error('Label feed returned an unreadable body (truncated stream?)'));
    await flush();
    expect(seen.errors).toHaveLength(1);
    expect(seen.states).toEqual(['loading', 'error']);

    loader.refetch();
    await flush();
    expect(fetches).toHaveLength(2);
    fetches[1].resolve(FC);
    await flush();
    expect(seen.data).toHaveLength(1);
    expect(seen.states).toEqual(['loading', 'error', 'loading', 'idle']);
  });

  test('a moveend after a failure retries on its own (the failed bbox is not remembered)', async () => {
    const map = stubMap();
    build(map);
    fetches[0].reject(new Error('boom'));
    await flush();

    await settleMove(map); // Same viewport — still refetches, because the failure stored no bbox.
    expect(fetches).toHaveLength(2);
  });

  test('subscribing after data has arrived replays the latest emission', async () => {
    const map = stubMap();
    const { loader } = build(map);
    fetches[0].resolve(FC);
    await flush();

    const late = vi.fn();
    loader.onData(late);
    expect(late).toHaveBeenCalledTimes(1);
    expect(late.mock.calls[0][0]).toBe(FC);
    expect(late.mock.calls[0][1]).toEqual({ isInitial: true });
  });

  test('the default floor predicate asks util.isMobile', async () => {
    useUtil({ isMobile: () => true });
    const map = stubMap({ zoom: 10 });
    const loader = new ViewportLabelLoader(map, 'http://localhost/labels/all');
    const states = [];
    loader.onStateChange((s) => states.push(s));
    loader.start();
    expect(states).toEqual(['belowFloor']);
    expect(fetches).toHaveLength(0);
  });

  test('a subscriber that joins mid-fetch hears the current state at once', async () => {
    const map = stubMap();
    const { loader } = build(map);
    const states = [];
    loader.onStateChange((state) => states.push(state));
    expect(states).toEqual(['loading']);
  });

  test('destroy() mid-fetch drops the response and runs no queued follow-up', async () => {
    const map = stubMap();
    const { loader, seen } = build(map);
    map.view = bounds(5, 5, 5.1, 5.1);
    await settleMove(map); // Queued behind the in-flight request.

    loader.destroy();
    await flush();
    expect(fetches).toHaveLength(1);
    expect(seen.data).toHaveLength(0);
    expect(seen.errors).toHaveLength(0);
  });

  // #6150: the Label Map's Progress view shows the map without labels, so moving around it must not download any.
  describe('paused', () => {
    test('moves fetch nothing while paused, and resuming fetches the view as it is by then', async () => {
      const map = stubMap();
      const { loader } = build(map);
      fetches[0].resolve(FC);
      await flush();

      loader.setPaused(true);
      map.view = bounds(5, 5, 5.1, 5.1);
      await settleMove(map);
      map.view = bounds(9, 9, 9.1, 9.1);
      await settleMove(map);
      expect(fetches).toHaveLength(1);

      loader.setPaused(false);
      expect(fetches).toHaveLength(2);
      expect(bboxOf(1)[0]).toBeCloseTo(8.95);
    });

    test('resuming where the view is still covered fetches nothing', async () => {
      const { loader } = build(stubMap());
      fetches[0].resolve(FC);
      await flush();
      loader.setPaused(true);
      loader.setPaused(true);
      loader.setPaused(false);
      loader.setPaused(false);
      expect(fetches).toHaveLength(1);
    });

    test('a loader paused before it starts waits for start, then for the resume', async () => {
      const loader = new ViewportLabelLoader(stubMap(), 'http://localhost/labels/all', { floorApplies: () => false });
      loader.setPaused(true);
      loader.setPaused(false);
      expect(fetches).toHaveLength(0);
      loader.setPaused(true);
      loader.start();
      expect(fetches).toHaveLength(0);
      loader.setPaused(false);
      expect(fetches).toHaveLength(1);
    });

    test('a fetch already in flight still lands', async () => {
      const { loader, seen } = build(stubMap());
      loader.setPaused(true);
      fetches[0].resolve(FC);
      await flush();
      expect(seen.data).toHaveLength(1);
    });
  });

  test('destroy() unbinds from the map', async () => {
    const map = stubMap();
    const { loader } = build(map);
    fetches[0].resolve(FC);
    await flush();

    loader.destroy();
    map.view = bounds(5, 5, 5.1, 5.1);
    await settleMove(map);
    expect(fetches).toHaveLength(1);
  });
});
