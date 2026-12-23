/**
 * Tests the contribution map the dashboard and public profile share (frontend/js/user-dashboard/contributionMap.js,
 * #5840): what it asks the shared PSMap for, the label clicks it routes to the page's popup, the scroll-wheel zoom
 * that only works with the pointer over the map, that a map that fails to load still settles the promise the
 * dashboard's sections are waiting on, and the admin view's prev/next paging through the map's labels (#6191).
 */

import { loadModules, mockModule } from './loader.js';
import { flush } from './support/routeFetch.js';

/** What the fakes saw during one load; rebuilt per test. */
let h;

mockModule('frontend/js/ps-map/createPSMap.js', () => ({
  createPSMap: (params) => {
    h.params = params;
    return h.created;
  },
}));
mockModule('frontend/js/ps-map/MapSidebarFilter.js', () => ({
  MapSidebarFilter: class {
    constructor(...args) { h.filterArgs = args; }

    /** Records each pass; the map makes one with no changes, to read the sidebar as the page rendered it. */
    applyState(...args) { (h.applyStateCalls ??= []).push(args); }

    /** The map's filters, as the fake page has them: a label is shown unless its type is in `h.hiddenTypes`. */
    matchesFilters(labelType) { return !h.hiddenTypes.has(labelType); }
  },
}));

const { loadContributionMap } = await loadModules('frontend/js/user-dashboard/contributionMap.js');

/** @returns {object} A map with just the scroll-zoom handler, recording whether it's on. */
const fakeMap = () => {
  const map = { zoomOnScroll: true };
  map.scrollZoom = { enable: () => { map.zoomOnScroll = true; }, disable: () => { map.zoomOnScroll = false; } };
  return map;
};

const OPTS = { mapId: 'user-dashboard-choropleth', streetsURL: '/s', labelsURL: '/l' };

beforeEach(() => {
  h = { map: fakeMap(), hiddenTypes: new Set() };
  // The map's label tracker, labels bucketed by type and listed out of id order, as the feed can arrive.
  const feature = (id, type) => ({ properties: { label_id: id, label_type: type }, geometry: { coordinates: [0, 0] } });
  h.layers = {
    sortedLabels: { Obstacle: [feature(3, 'Obstacle')], CurbRamp: [feature(7, 'CurbRamp'), feature(1, 'CurbRamp')] },
  };
  h.created = Promise.resolve([h.map, null, null, null, h.layers]);
  window.appManager = { ready: (fn) => fn() };
  document.body.innerHTML = `
    <div id="user-dashboard-choropleth-holder"><div id="user-dashboard-choropleth"></div></div>`;
  delete window.udLabelPopupReady;
});

test('waits for the app to be ready before building anything', () => {
  window.appManager = { ready: () => {} };
  loadContributionMap(OPTS);
  expect(h.params).toBeUndefined();
});

test('draws the mapper\'s streets and labels, legend tucked away, without the high-quality filter', async () => {
  await expect(loadContributionMap(OPTS)).resolves.toBe(h.map);
  expect(h.params).toMatchObject({
    mapName: 'user-dashboard-choropleth', streetsURL: '/s', labelsURL: '/l',
    regionsURL: '/regions', uiSource: 'UserMap', sidebarStartsCollapsed: true, differentiateUnauditedStreets: true,
  });
  expect(h.filterArgs).toEqual([h.map, h.layers, { highQualityFilter: false }]);
});

test('reads the sidebar as the page rendered it, so an admin\'s checked "incorrect" reaches the map', async () => {
  await loadContributionMap(OPTS);
  expect(h.applyStateCalls).toEqual([[]]);
});

test('the wheel zooms the map only while the pointer is over it, and scrolls the page otherwise', async () => {
  await loadContributionMap(OPTS);
  const holder = document.getElementById('user-dashboard-choropleth-holder');
  expect(h.map.zoomOnScroll).toBe(false);
  holder.dispatchEvent(new MouseEvent('mouseenter'));
  expect(h.map.zoomOnScroll).toBe(true);
  holder.dispatchEvent(new MouseEvent('mouseleave'));
  expect(h.map.zoomOnScroll).toBe(false);
});

describe('with clickable labels', () => {
  test('a label click opens the page\'s popup once it\'s ready, whenever that is', async () => {
    let popupReady;
    window.udLabelPopupReady = new Promise((resolve) => { popupReady = resolve; });
    await loadContributionMap(OPTS);

    const popup = { showLabel: vi.fn(async () => {}) };
    const shown = h.params.popupLabelViewer.showLabel(42, 'UserMap');
    popupReady(popup);
    await shown;
    expect(popup.showLabel).toHaveBeenCalledWith(42, 'UserMap');
  });

  test('a click does nothing when the page\'s popup failed to build', async () => {
    window.udLabelPopupReady = Promise.resolve(null);
    await loadContributionMap(OPTS);
    await expect(h.params.popupLabelViewer.showLabel(42, 'UserMap')).resolves.toBeUndefined();
  });
});

describe('sequential paging (the admin\'s view of a user\'s dashboard, #6191)', () => {
  test('hands the page\'s popup a navigator over the map\'s labels in id order, within its filters', async () => {
    const popup = { setNearbyNavigator: vi.fn() };
    window.udLabelPopupReady = Promise.resolve(popup);
    await loadContributionMap({ ...OPTS, sequentialPaging: true });
    await flush();

    expect(popup.setNearbyNavigator).toHaveBeenCalledTimes(1);
    const [nav] = popup.setNearbyNavigator.mock.calls[0];
    expect(nav.next(1)).toBe(3);
    expect(nav.next(3)).toBe(7);
    expect(nav.prev(7)).toBe(3);
    expect(nav.position(3)).toEqual({ k: 2, n: 3 });

    // The sidebar filters are read on each step, so hiding a type takes effect at once.
    h.hiddenTypes.add('Obstacle');
    expect(nav.next(1)).toBe(7);
    expect(nav.position(3)).toBeNull();
  });

  test('is off unless asked for: the popup is never handed a navigator', async () => {
    const popup = { setNearbyNavigator: vi.fn() };
    window.udLabelPopupReady = Promise.resolve(popup);
    await loadContributionMap(OPTS);
    await flush();
    expect(popup.setNearbyNavigator).not.toHaveBeenCalled();
  });

  test('a popup that failed to build leaves the map as it is', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    window.udLabelPopupReady = Promise.resolve(null);
    await expect(loadContributionMap({ ...OPTS, sequentialPaging: true })).resolves.toBe(h.map);
    await flush();
    expect(error).not.toHaveBeenCalled();
  });

  test('a page that exposes no popup still gets its map, scroll zoom included', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(loadContributionMap({ ...OPTS, sequentialPaging: true })).resolves.toBe(h.map);
    expect(h.map.zoomOnScroll).toBe(false);
    await flush();
    expect(error).not.toHaveBeenCalled();
  });

  test('a navigator hand-over that throws is logged, not left as an unhandled rejection', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failure = new Error('no arrows');
    window.udLabelPopupReady = Promise.resolve({ setNearbyNavigator: () => { throw failure; } });
    await expect(loadContributionMap({ ...OPTS, sequentialPaging: true })).resolves.toBe(h.map);
    await flush();
    expect(error).toHaveBeenCalledWith('Label paging setup failed', failure);
  });
});

test('a map that fails to load is logged and settles as null, so no section waits forever', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const failure = new Error('style failed');
  h.created = Promise.reject(failure);
  await expect(loadContributionMap(OPTS)).resolves.toBeNull();
  await flush();
  expect(error).toHaveBeenCalledWith('Contribution map failed to load', failure);
});
