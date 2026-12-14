/**
 * The Label Map's two views and its neighborhood card (#6150).
 *
 * What only a browser can say: that the Progress view takes the label filters out of the panel and asks for no
 * labels, that the list is a keyboard's way to a neighborhood's card and hands focus back, that an empty part of a
 * neighborhood answers the pointer in the Labels view while a street drawn over it keeps the pointer to itself, that
 * a view's default streets wait for the zoom, that zooming in hands the map from the shading to the streets, and that
 * the switch never wraps or spills in a narrow panel.
 *
 * Every case serves its own four neighborhoods and its own (empty) label feed, so none reads the database: they
 * behave the same against a seeded dev schema and CI's. The card's button leads to Explore, which builds a billable
 * panorama, so no case ever clicks it; its address is read instead.
 */
const {test, expect, stubMapbox, waitForAppReady} = require('./fixtures');
const AxeBuilder = require('@axe-core/playwright').default;
const {WCAG_TAGS, partitionViolations, formatViolations} = require('./a11y-allowlist');

const EMPTY = {type: 'FeatureCollection', features: []};
/** The width of each fixture neighborhood, in degrees: a few hundred pixels at the zoom the cases open on. */
const SIDE = 0.01;
const ZOOM = 13;

/**
 * Four neighborhoods in a row, the second on the city's center. Two have streets left to explore (Alder Row, then
 * Birch Hill); Cedar Flats is explored but half of it is on older imagery; Dogwood Court is two meters short of its
 * total, which the backend shows as 100% and counts as done. `percent` and `needsExploring` are written out as the
 * backend would report them: deciding them is RegionCompletionTable's job, not a page's and not this fixture's.
 */
const NEIGHBORHOODS = [
  {region_id: 101, name: 'Alder Row', offset: -1.2, rate: 0.2, percent: 20, needsExploring: true, outdated: 0},
  {region_id: 102, name: 'Birch Hill', offset: 0, rate: 0.64, percent: 64, needsExploring: true, outdated: 1400},
  {region_id: 103, name: 'Cedar Flats', offset: 1.2, rate: 1, percent: 100, needsExploring: false, outdated: 5000},
  {region_id: 104, name: 'Dogwood Court', offset: 2.4, rate: 0.9998, percent: 100, needsExploring: false, outdated: 0},
];
const TOTAL_M = 10000;

/**
 * @param {{lat: number, lng: number}} center - The city's center.
 * @param {{offset: number}} neighborhood - One of NEIGHBORHOODS.
 * @returns {[number, number]} The middle of that neighborhood, as [lng, lat].
 */
const middleOf = (center, neighborhood) => [center.lng + neighborhood.offset * SIDE, center.lat];

/**
 * Serves the fixture neighborhoods, their completion numbers, the given streets and an empty label feed.
 * @param {import('@playwright/test').BrowserContext} context
 * @param {{lat: number, lng: number}} center - The city's center.
 * @param {object} [options]
 * @param {object[]} [options.streets=[]] - Street features for `/contribution/streets/all`.
 * @returns {Promise<URL[]>} The label feed requests made so far, growing as the page makes more.
 */
async function serveCity(context, center, {streets = []} = {}) {
  const half = SIDE / 2;
  const regions = NEIGHBORHOODS.map((n) => {
    const [lng, lat] = middleOf(center, n);
    return {
      type: 'Feature',
      properties: {region_id: n.region_id, name: n.name, user_completed: false},
      geometry: {
        type: 'Polygon',
        coordinates: [[[lng - half, lat - half], [lng + half, lat - half], [lng + half, lat + half],
          [lng - half, lat + half], [lng - half, lat - half]]],
      },
    };
  });
  const rates = NEIGHBORHOODS.map((n) => ({
    region_id: n.region_id, name: n.name, total_distance_m: TOTAL_M, completed_distance_m: TOTAL_M * n.rate,
    outdated_distance_m: n.outdated, rate: n.rate, explored_percent: n.percent, needs_exploring: n.needsExploring,
  }));
  const feed = [];
  await context.route((url) => url.pathname === '/regions', (route) => route.fulfill({
    json: {type: 'FeatureCollection', features: regions},
  }));
  await context.route((url) => url.pathname === '/regions/completionRates', (route) => route.fulfill({json: rates}));
  await context.route('**/contribution/streets/all*', (route) => route.fulfill({
    json: {type: 'FeatureCollection', features: streets},
  }));
  await context.route('**/labels/all*', (route) => {
    feed.push(new URL(route.request().url()));
    return route.fulfill({json: EMPTY});
  });
  return feed;
}

/**
 * Opens the Label Map on the fixture neighborhoods and waits for its panel to take input.
 * @param {import('@playwright/test').Page} page
 * @param {{lat: number, lng: number}} center - The city's center.
 * @param {string} [query=''] - Extra query params, e.g. `view=progress`.
 * @param {number} [zoom=ZOOM] - The zoom to open at.
 */
async function openLabelMap(page, center, query = '', zoom = ZOOM) {
  const response = await page.goto(`/labelMap?lat=${center.lat}&lng=${center.lng}&zoom=${zoom}${query && `&${query}`}`);
  expect(response.status()).toBeLessThan(400);
  await waitForAppReady(page);
  await expect(page.locator('#filter-sidebar')).not.toHaveClass(/filter-sidebar--loading/);
  // The neighborhoods are drawn: until then the canvas has nothing under the pointer to answer for.
  await page.waitForFunction(() => window.map?.map?.queryRenderedFeatures({layers: ['region-polygons']}).length > 0);
}

/**
 * @param {import('@playwright/test').Page} page
 * @param {[number, number]} lngLat - A place on the map.
 * @returns {Promise<{x: number, y: number}>} Where that is in the window.
 */
async function pixelOf(page, lngLat) {
  return page.evaluate((at) => {
    const point = window.map.map.project(at);
    const canvas = window.map.map.getCanvas().getBoundingClientRect();
    return {x: canvas.left + point.x, y: canvas.top + point.y};
  }, lngLat);
}

/**
 * Rests the pointer on a place: two moves, since a pointer that arrives in one jump has not "moved" over the map.
 * @param {import('@playwright/test').Page} page
 * @param {[number, number]} lngLat - A place on the map.
 * @returns {Promise<{x: number, y: number}>} Where the pointer now is.
 */
async function restPointerOn(page, lngLat) {
  const {x, y} = await pixelOf(page, lngLat);
  await page.mouse.move(x - 6, y - 6);
  await page.mouse.move(x, y);
  return {x, y};
}

const viewRadio = (page, name) => page.locator(`input[name="labelmap-view"][value="${name}"]`);
const viewOption = (page, name) => page.locator(`label[for="labelmap-view-${name}"]`);
const rows = (page) => page.locator('.ps-region-progress__row');
const card = (page) => page.locator('.ps-region-card');
const tooltip = (page) => page.locator('.ps-region-tooltip');

test.describe('/labelMap views', () => {
  let center;

  test.beforeEach(async ({page, context}) => {
    await stubMapbox(context);
    center = (await (await page.request.get('/cityMapParams')).json()).city_center;
  });

  test('opens on Labels, with a switch that says only which view is which', async ({
    page, context, consoleErrors,
  }) => {
    await serveCity(context, center);
    await openLabelMap(page, center);

    await expect(viewRadio(page, 'labels')).toBeChecked();
    await expect(page.locator('#filter-sidebar')).toHaveAttribute('data-map-view', 'labels');
    await expect(page.getByRole('radio', {name: 'Labels', exact: true})).toBeVisible();
    await expect(page.getByRole('radio', {name: 'Progress', exact: true})).toBeVisible();
    await expect(page.locator('.ps-region-progress')).toBeHidden();
    await expect(page.locator('[data-filter-section="severity"]')).toBeVisible();
    expect(consoleErrors).toEqual([]);
  });

  test('Progress swaps the label filters for the neighborhoods needing help, and Labels brings them back', async ({
    page, context, consoleErrors,
  }) => {
    await serveCity(context, center);
    await openLabelMap(page, center);
    await viewOption(page, 'progress').click();

    await expect(page).toHaveURL(/[?&]view=progress/);
    for (const section of ['severity', 'label-type', 'validations']) {
      await expect(page.locator(`[data-filter-section="${section}"]`)).toBeHidden();
    }
    await expect(page.locator('[data-filter-section="streets"]')).toBeVisible();
    // What is left to explore first, then the explored neighborhood with streets on older imagery.
    await expect(rows(page).locator('.ps-region-progress__name'))
      .toHaveText(['Alder Row', 'Birch Hill', 'Cedar Flats']);
    await expect(rows(page).locator('.ps-region-progress__percent')).toHaveText(['20%', '64%']);
    await expect(rows(page).nth(2).locator('.ps-region-progress__recheck-text')).toHaveText(/^\d.* to re-check$/);
    // Each row's bar is filled to its share: a fill the layout ignores would leave every bar empty.
    const bars = await rows(page).locator('.ps-region-progress__track').evaluateAll((tracks) => tracks.map((track) => (
      Math.round(100 * track.firstElementChild.getBoundingClientRect().width / track.getBoundingClientRect().width))));
    expect(bars).toEqual([20, 64]);
    await expect(page.locator('.ps-region-legend')).toBeVisible();
    await expect(page.locator('.map-download-control')).toBeHidden();
    await expect(page.locator('#labelmap-view-status')).toHaveText(/progress/i);

    await viewOption(page, 'labels').click();
    await expect(page).not.toHaveURL(/view=/);
    await expect(page.locator('[data-filter-section="severity"]')).toBeVisible();
    await expect(page.locator('.ps-region-progress')).toBeHidden();
    await expect(page.locator('.ps-region-legend')).toHaveCount(0);
    await expect(page.locator('.map-download-control')).toBeVisible();
    expect(consoleErrors).toEqual([]);
  });

  test('a Progress link asks for no labels until the reader switches to them', async ({page, context}) => {
    const feed = await serveCity(context, center);
    await openLabelMap(page, center, 'view=progress');

    await expect(viewRadio(page, 'progress')).toBeChecked();
    await expect(page.locator('#labelmap-loading-card')).toBeHidden();
    await page.evaluate(() => window.map.map.panBy([40, 40], {animate: false}));
    await page.waitForTimeout(1000); // Longer than the label loader's debounce.
    expect(feed).toHaveLength(0);

    await viewOption(page, 'labels').click();
    await expect.poll(() => feed.length, {message: 'the Labels view fetches its labels'}).toBe(1);

    // Back in Progress, moving the map fetches nothing more.
    await viewOption(page, 'progress').click();
    await page.evaluate(() => {
      const map = window.map.map;
      map.jumpTo({center: [map.getCenter().lng + 0.2, map.getCenter().lat + 0.2]});
    });
    await page.waitForTimeout(1000);
    expect(feed).toHaveLength(1);
  });

  test('a neighborhood a few meters short of done reads 100% everywhere, and is not listed', async ({
    page, context,
  }) => {
    await serveCity(context, center);
    const dogwood = NEIGHBORHOODS[3];
    await openLabelMap(page, {lng: middleOf(center, dogwood)[0], lat: center.lat}, 'view=progress');

    await expect(rows(page)).toHaveCount(3);
    await expect(rows(page).filter({hasText: 'Dogwood Court'})).toHaveCount(0);
    const {x, y} = await restPointerOn(page, middleOf(center, dogwood));
    await expect(tooltip(page)).toHaveText('Dogwood Court · 100% explored');
    await page.mouse.click(x, y);
    await expect(card(page).locator('.ps-region-card__rate')).toHaveText('100% explored');
    await expect(card(page).locator('.ps-region-card__left')).toHaveText('Every street here is explored.');
    await expect(card(page).locator('.ps-region-card__cta')).toHaveText('Explore it anyway');
  });

  test('an explored neighborhood on older imagery asks for a re-check in plain words', async ({page, context}) => {
    await serveCity(context, center);
    // A `measure` an older link carries changes nothing: progress is counted one way.
    await openLabelMap(page, center, 'view=progress&measure=uptodate');

    await expect(page.locator('.ps-region-legend .ps-map-legend__title')).toHaveText('Streets explored');
    await expect(page.locator('input[name="labelmap-measure"]')).toHaveCount(0);
    const cedar = rows(page).nth(2);
    await expect(cedar).toHaveAccessibleName(/^Cedar Flats, \d.* to re-check$/);
    await cedar.click();
    await expect(card(page).locator('.ps-region-card__rate')).toHaveText('100% explored');
    await expect(card(page).locator('.ps-region-card__left')).toHaveText(/on older imagery to re-check$/);
    await expect(card(page).locator('.ps-region-card__cta')).toHaveText('Re-explore this neighborhood');
    await expect(page.locator('.ps-region-progress')).not.toContainText(/up to date|outdated/i);
    await expect(card(page)).not.toContainText(/up to date|outdated/i);
  });

  test('zooming in hands the map over from the shading to the streets, and the key says so', async ({
    page, context,
  }) => {
    await serveCity(context, center);
    await openLabelMap(page, center, 'view=progress', 12.5);
    const legend = page.locator('.ps-region-legend');
    const handoff = () => legend.evaluate((el) => el.style.getPropertyValue('--region-handoff'));
    /** The fill's opacity at the map's zoom, read off the paint expression's stops. */
    const fillOpacity = () => page.evaluate(() => {
      const map = window.map.map;
      const [, , , fromZoom, far, toZoom, near] = map.getPaintProperty('region-polygons', 'fill-opacity');
      const t = Math.min(1, Math.max(0, (map.getZoom() - fromZoom) / (toZoom - fromZoom)));
      return far + t * (near - far);
    });

    /** Where the legend and the zoom buttons stand in the map's top-right corner. */
    const corner = () => page.evaluate(() => {
      const box = (selector) => document.querySelector(selector).getBoundingClientRect();
      const [key, zoom] = [box('.ps-region-legend'), box('.mapboxgl-ctrl-top-right .mapboxgl-ctrl-group')];
      return {keyRight: key.right, keyBottom: key.bottom, zoomRight: zoom.right, zoomTop: zoom.top};
    });

    expect(await fillOpacity()).toBeGreaterThanOrEqual(0.7);
    expect(await handoff()).toBe('0.00');
    await expect(legend.locator('.ps-region-legend__note')).toBeHidden();
    // The legend over the zoom buttons, both against the same edge.
    const far = await corner();
    expect(far.zoomTop).toBeGreaterThan(far.keyBottom);
    expect(far.zoomRight).toBe(far.keyRight);

    await page.evaluate(() => window.map.map.jumpTo({zoom: 15.5}));
    expect(await fillOpacity()).toBeLessThanOrEqual(0.2);
    await expect(legend.locator('.ps-region-legend__note')).toHaveText('Zoomed in: the streets show what is left.');
    expect(await handoff()).toBe('1.00');
    // The note made the legend taller, into room held open for it: the zoom buttons have not moved under the
    // pointer that is pressing them.
    const near = await corner();
    expect(near.keyBottom).toBeGreaterThan(far.keyBottom);
    expect(near.zoomTop).toBe(far.zoomTop);
    expect(near.zoomTop).toBeGreaterThan(near.keyBottom);
    // The outlines stay, so a neighborhood can still be told from its neighbor and pointed at.
    expect(await page.evaluate(() => window.map.map.getLayoutProperty('region-polygons-outline', 'visibility')))
      .not.toBe('none');
    await restPointerOn(page, middleOf(center, NEIGHBORHOODS[1]));
    await expect(tooltip(page)).toHaveText('Birch Hill · 64% explored');
  });

  test('the list is the keyboard\'s way to a neighborhood: Enter opens its card, Escape hands focus back', async ({
    page, context, consoleErrors,
  }) => {
    await serveCity(context, center);
    await openLabelMap(page, center, 'view=progress');

    await rows(page).nth(1).focus();
    await page.keyboard.press('Enter');

    await expect(card(page)).toBeVisible();
    await expect(card(page)).toHaveAttribute('role', 'dialog');
    await expect(card(page).locator('.ps-region-card__name')).toHaveText('Birch Hill');
    await expect(card(page).locator('.ps-region-card__rate')).toHaveText('64% explored');
    await expect(rows(page).nth(1)).toHaveAttribute('aria-current', 'true');
    await expect(page).toHaveURL(/[?&]regionId=102/);
    // Focus is on the way into Explore, whose address is read and never followed (it would build a panorama).
    const cta = card(page).locator('.ps-region-card__cta');
    await expect(cta).toBeFocused();
    await expect(cta).toHaveAttribute('href', '/explore?regionId=102');
    await expect(cta).toHaveText('Explore this neighborhood');
    // The card sits clear of the panel it was opened from.
    const cardBox = await page.locator('.ps-region-card-popup').boundingBox();
    const panelBox = await page.locator('#filter-sidebar').boundingBox();
    expect(cardBox.x).toBeGreaterThanOrEqual(panelBox.x + panelBox.width);

    await page.keyboard.press('Tab');
    await expect(card(page).locator('.ps-region-card__close')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(card(page)).toHaveCount(0);
    await expect(rows(page).nth(1)).toBeFocused();
    await expect(page).not.toHaveURL(/regionId=/);
    expect(consoleErrors).toEqual([]);
  });

  test('a link to a neighborhood reopens its card in the Progress view', async ({page, context}) => {
    await serveCity(context, center);
    const response = await page.goto('/labelMap?view=progress&regionId=103');
    expect(response.status()).toBeLessThan(400);
    await waitForAppReady(page);

    await expect(card(page).locator('.ps-region-card__name')).toHaveText('Cedar Flats');
    // Fully explored, half of it on older imagery: the invitation is to go round again.
    await expect(card(page).locator('.ps-region-card__cta')).toHaveText('Re-explore this neighborhood');
    await expect(card(page).locator('.ps-region-card__cta')).toHaveAttribute('href', '/explore?regionId=103');
  });

  test('in the Labels view an empty part of a neighborhood names it on hover and opens its card on click', async ({
    page, context, consoleErrors,
  }) => {
    await serveCity(context, center);
    await openLabelMap(page, center);

    const {x, y} = await restPointerOn(page, middleOf(center, NEIGHBORHOODS[1]));
    await expect(tooltip(page)).toHaveText('Birch Hill · 64% explored');
    // Off to one side of the pointer, and transparent to it: it can never take a click meant for the map.
    const tip = await tooltip(page).boundingBox();
    expect(tip.x).toBeGreaterThan(x);
    expect(tip.y).toBeGreaterThan(y);
    await expect(tooltip(page)).toHaveCSS('pointer-events', 'none');

    await page.mouse.click(x, y);
    await expect(card(page).locator('.ps-region-card__name')).toHaveText('Birch Hill');
    await expect(tooltip(page)).toHaveCount(0);
    // A pointer opened it, so focus has not moved into it.
    await expect(card(page).locator('.ps-region-card__cta')).not.toBeFocused();
    // In this view `regionId` means "frame this neighborhood", so the selection stays out of the link.
    await expect(page).not.toHaveURL(/regionId=/);

    await card(page).locator('.ps-region-card__close').click();
    await expect(card(page)).toHaveCount(0);
    expect(consoleErrors).toEqual([]);
  });

  test('a view\'s default streets wait for the zoom, and a street drawn over a neighborhood keeps the pointer', async ({
    page, context,
  }) => {
    const [lng, lat] = middleOf(center, NEIGHBORHOODS[1]);
    const onStreet = [lng, lat + SIDE / 5];
    // A block from the street: far enough to be clear of it, near enough to be on screen once zoomed in on it.
    const offStreet = [lng, onStreet[1] - SIDE / 10];
    const street = {
      type: 'Feature',
      properties: {street_edge_id: 9001, way_type: 'residential', region_id: 102, audited: false, outdated: false},
      geometry: {type: 'LineString', coordinates: [[lng - SIDE / 3, onStreet[1]], [lng + SIDE / 3, onStreet[1]]]},
    };
    await serveCity(context, center, {streets: [street]});
    await openLabelMap(page, center);

    // Zoomed out: "Unaudited" is checked but held back, and the panel says why nothing is drawn.
    await expect(page.locator('#unaudited-street')).toBeChecked();
    await expect(page.locator('#filter-sidebar-streets-note')).toBeVisible();
    await restPointerOn(page, onStreet);
    await expect(tooltip(page)).toHaveText(/Birch Hill/);

    // Zoomed in: the street is drawn, and where it is the neighborhood stands down.
    await page.evaluate((at) => window.map.map.jumpTo({center: at, zoom: 15.5}), onStreet);
    await expect(page.locator('#filter-sidebar-streets-note')).toBeHidden();
    await page.waitForFunction(() => window.map.map.queryRenderedFeatures({layers: ['streets']}).length > 0);
    await restPointerOn(page, onStreet);
    await page.waitForTimeout(600); // Longer than the tooltip's dwell.
    await expect(tooltip(page)).toHaveCount(0);

    await restPointerOn(page, offStreet);
    await expect(tooltip(page)).toHaveText(/Birch Hill/);

    // A street row the reader sets is a choice, drawn at every zoom from then on.
    await page.locator('label[for="audited-street"]').click();
    await page.evaluate(() => window.map.map.jumpTo({zoom: 12}));
    await expect(page.locator('#filter-sidebar-streets-note')).toBeHidden();
    await expect(page).toHaveURL(/[?&]streets=/);
  });

  test('the Progress view and its open card meet WCAG 2.1 AA', async ({page, context}) => {
    await serveCity(context, center);
    await openLabelMap(page, center, 'view=progress');
    await rows(page).first().focus();
    await page.keyboard.press('Enter');
    await expect(card(page)).toBeVisible();

    const results = await new AxeBuilder({page}).withTags(WCAG_TAGS).analyze();
    const {blocking} = partitionViolations('/labelMap', results.violations);
    expect(formatViolations(blocking)).toEqual([]);
  });

  test.describe('in German, in the narrowest panel', () => {
    test.use({locale: 'de-DE'});

    test('the switch stays on one line and inside the panel', async ({page, context}) => {
      await context.addCookies([{name: 'PLAY_LANG', value: 'de', url: test.info().project.use.baseURL}]);
      await serveCity(context, center);
      await openLabelMap(page, center, 'view=progress');
      // MapSidebarDrawer's minimum, which a reader reaches by dragging the panel's edge.
      await page.locator('#filter-sidebar').evaluate((sidebar) => { sidebar.style.width = '280px'; });

      const options = page.locator('.filter-sidebar__view .ps-segmented__option');
      await expect(options).toHaveText([/Beschriftungen/, /Fortschritt/]);
      const boxes = await options.evaluateAll((els) => els.map((el) => el.getBoundingClientRect().toJSON()));
      expect(boxes[0].top).toBe(boxes[1].top);
      expect(boxes[0].height).toBe(boxes[1].height);
      const overflow = await page.locator('#filter-sidebar').evaluate((sidebar) => ({
        panel: sidebar.scrollWidth - sidebar.clientWidth,
        options: [...sidebar.querySelectorAll('.filter-sidebar__view .ps-segmented__option')]
          .map((el) => el.scrollWidth - el.clientWidth),
      }));
      expect(overflow).toEqual({panel: 0, options: [0, 0]});
    });
  });
});
