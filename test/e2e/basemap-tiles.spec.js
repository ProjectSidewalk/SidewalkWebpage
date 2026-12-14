/**
 * The one spec where a full-page map draws real tiles (#6164). CI's app has no tile archive, so every other spec sees
 * these maps on a plain background, and an upgrade of MapLibre, the archive reader or the layer list that left the
 * basemap blank on every page would pass them all. Here the browser is handed a two-tile archive and the real
 * libraries have to turn it into streets, water and names.
 */
const fs = require('fs');
const path = require('path');
const {test, expect, stubMapbox, stubMapBaseLayers, waitForAppReady} = require('./fixtures');

const ARCHIVE = fs.readFileSync(path.join(__dirname, 'fixtures/basemap/seattle-waterfront.pmtiles'));
const ARCHIVE_URL = '/basemap/e2e-waterfront.pmtiles';

// Inside the archive's tiles. The window is wider than they are, so tiles the archive lacks are asked for too.
const CENTER = {lat: 47.609, lng: -122.34425};
const ZOOM = 15;

/**
 * Answers the archive reader's byte-range requests from the fixture file, the way the app serves a real archive.
 * @param {import('@playwright/test').BrowserContext} context - The context whose requests to answer.
 * @returns {Promise<void>}
 */
async function serveArchive(context) {
  await context.route((url) => url.pathname === ARCHIVE_URL, (route) => {
    const [, first, last] = route.request().headers().range.match(/^bytes=(\d+)-(\d+)$/).map(Number);
    const end = Math.min(last, ARCHIVE.length - 1);
    return route.fulfill({
      status: 206,
      contentType: 'application/vnd.pmtiles',
      headers: {'Content-Range': `bytes ${first}-${end}/${ARCHIVE.length}`},
      body: ARCHIVE.subarray(first, end + 1),
    });
  });
}

/**
 * Has the app name the fixture archive as the city's only one, and opens its maps where the archive is.
 * @param {import('@playwright/test').BrowserContext} context - The context whose requests to answer.
 * @returns {Promise<void>}
 */
async function useArchive(context) {
  await context.route((url) => url.pathname === '/cityMapParams', async (route) => {
    const response = await route.fetch();
    const params = await response.json();
    return route.fulfill({response, json: {
      ...params,
      city_center: CENTER,
      default_zoom: ZOOM,
      southwest_boundary: {lat: CENTER.lat - 0.05, lng: CENTER.lng - 0.05},
      northeast_boundary: {lat: CENTER.lat + 0.05, lng: CENTER.lng + 0.05},
      basemap: {...params.basemap, archives: [ARCHIVE_URL]},
    }});
  });
}

test('a full-page map draws streets, water and names from a tile archive', async ({page, context, consoleErrors}) => {
  await stubMapbox(context);
  await stubMapBaseLayers(context);
  await context.route('**/labels/all*', (route) => route.fulfill({json: {type: 'FeatureCollection', features: []}}));
  await serveArchive(context);
  await useArchive(context);

  const assets = [];
  page.on('response', (response) => {
    const {pathname} = new URL(response.url());
    if (/^\/basemap\/(glyphs|sprites)\//.test(pathname)) assets.push({pathname, status: response.status()});
  });

  await page.goto('/labelMap');
  await waitForAppReady(page);
  await page.waitForFunction(() => Boolean(window.map && window.map.map));

  const drawn = await page.evaluate(() => new Promise((resolve) => {
    const map = window.map.map;
    const count = (sourceLayer) => map.querySourceFeatures('basemap', {sourceLayer}).length;
    // `idle` is when every tile asked for has answered and the names and icons have been placed.
    map.once('idle', () => resolve({
      roads: count('roads'),
      water: count('water'),
      labels: map.queryRenderedFeatures().filter((f) => f.source === 'basemap' && f.layer.type === 'symbol').length,
    }));
    map.triggerRepaint();
  }));

  expect(drawn.roads, 'streets read from the archive').toBeGreaterThan(0);
  expect(drawn.water, 'water read from the archive').toBeGreaterThan(0);
  expect(drawn.labels, 'names and icons placed on the map').toBeGreaterThan(0);

  const fonts = assets.filter(({pathname}) => pathname.startsWith('/basemap/glyphs/'));
  const icons = assets.filter(({pathname}) => pathname.startsWith('/basemap/sprites/'));
  expect(fonts.length, 'fonts were asked for').toBeGreaterThan(0);
  expect(icons.length, 'icons were asked for').toBeGreaterThan(0);
  expect(assets.filter(({status}) => status >= 400), 'every font and icon file is served').toEqual([]);

  // A tile the archive lacks must read as a gap to fill from a zoomed-out tile, never as an error.
  expect(consoleErrors).toEqual([]);
});
