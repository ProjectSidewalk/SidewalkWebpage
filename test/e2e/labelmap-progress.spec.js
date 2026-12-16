/**
 * The Label Map's two views and its neighborhood card (#6150).
 *
 * What only a browser can say: that the Progress view takes the label filters out of the panel and asks for no
 * labels, that the list is a keyboard's way to a neighborhood's card and hands focus back, that an empty part of a
 * neighborhood answers the pointer in the Labels view while a street drawn over it keeps the pointer to itself, that
 * a view's default streets wait for the zoom, that zooming in hands the map from the shading to the streets, that
 * the switch never wraps or spills in a narrow panel, that the card leads with Explore or with the neighborhood's
 * report according to what is left, that the sidebar's "Show progress for" radios recount the map and the list at
 * once and explain "current imagery" to a pointer, a keyboard and a finger, and that a city of a
 * hundred and fifty neighborhoods still fits the panel: a box that scrolls, and a field that finds a neighborhood
 * by name.
 *
 * Every case serves its own neighborhoods and its own (empty) label feed, so none reads the database: they behave
 * the same against a seeded dev schema and CI's. The card's way into Explore leads to a page that builds a billable
 * panorama, so no case ever follows it; its address is read instead. The report link is followed once, to a stand-in
 * page.
 */
const {test, expect, stubMapbox, waitForAppReady} = require('./fixtures');
const AxeBuilder = require('@axe-core/playwright').default;
const {AXE_OPTIONS, partitionViolations, formatViolations} = require('./a11y-allowlist');

const EMPTY = {type: 'FeatureCollection', features: []};
/** The width of each fixture neighborhood, in degrees: a few hundred pixels at the zoom the cases open on. */
const SIDE = 0.01;
const ZOOM = 13;

/**
 * Four neighborhoods in a row, the second on the city's center. Two have streets left to explore (Alder Row, then
 * Birch Hill); Cedar Flats is explored but most of it is on older imagery; Dogwood Court is two meters short of its
 * total, which the backend shows as 100% and counts as done. `percent` and `needsExploring` are written out as the
 * backend would report them, and so is `currentPercent`, the percent explored on current imagery (short of 100
 * wherever streets are on older imagery): deciding them is RegionCompletionTable's job, not a page's and not this
 * fixture's.
 */
const NEIGHBORHOODS = [
  {region_id: 101, name: 'Alder Row', offset: -1.2, rate: 0.2, percent: 20, needsExploring: true, outdated: 0,
    currentPercent: 20},
  {region_id: 102, name: 'Birch Hill', offset: 0, rate: 0.64, percent: 64, needsExploring: true, outdated: 1400,
    currentPercent: 50},
  {region_id: 103, name: 'Cedar Flats', offset: 1.2, rate: 1, percent: 100, needsExploring: false, outdated: 9000,
    currentPercent: 10},
  {region_id: 104, name: 'Dogwood Court', offset: 2.4, rate: 0.9998, percent: 100, needsExploring: false, outdated: 0,
    currentPercent: 100},
];
const TOTAL_M = 10000;

/**
 * @param {{lat: number, lng: number}} center - The city's center.
 * @param {{offset: number}} neighborhood - One of NEIGHBORHOODS.
 * @returns {[number, number]} The middle of that neighborhood, as [lng, lat].
 */
const middleOf = (center, neighborhood) => [center.lng + neighborhood.offset * SIDE, center.lat];

/**
 * Where the backend says a neighborhood's label goes: off its middle, as the pole of inaccessibility of a real
 * neighborhood usually is, so a label drawn there shows the page used it.
 * @param {[number, number]} middle - The neighborhood's middle, as [lng, lat].
 * @returns {[number, number]} [lng, lat].
 */
const labelPointOf = ([lng, lat]) => [lng, lat + SIDE / 4];

/** The first and second words of a big city's neighborhood names: fifteen by ten, some with accents to fold. */
const BIG_FIRST = ['Alder', 'Birch', 'Cedar', 'Côte', 'Dogwood', 'Elm', 'Fir', 'Güell', 'Hazel', 'Ivy', 'Juniper',
  'Kárpát', 'Linden', 'Maple', 'Ñandú'];
const BIG_SECOND = ['Park', 'Hill', 'Flats', 'Heights', 'Row', 'Court', 'Landing', 'Junction', 'Commons', 'Terrace'];

/**
 * A city of 150 neighborhoods on a 15 x 10 grid around the center, for the cases about a list too long to show.
 * Of each column's ten, seven have streets left (8% to 86% in the Côte column, which the cases read), two are
 * explored with streets on older imagery, and one has nothing left.
 * @param {{lat: number, lng: number}} center - The city's center.
 * @returns {object[]} Neighborhoods shaped as NEIGHBORHOODS, with `at` (their middle) in place of `offset`.
 */
function bigCity(center) {
  return BIG_FIRST.flatMap((first, col) => BIG_SECOND.map((second, row) => {
    const done = row >= 7;
    const rate = done ? 1 : (5 + row * 13 + col) / 100;
    const outdated = row === 7 || row === 8 ? 800 * row : 0;
    return {
      region_id: 1000 + col * 10 + row, name: `${first} ${second}`,
      at: [center.lng + (col - 7) * SIDE, center.lat + (row - 4.5) * SIDE],
      rate, percent: Math.round(rate * 100), needsExploring: !done, outdated,
      currentPercent: Math.round(rate * 100 - outdated / 100),
    };
  }));
}

/**
 * Serves the fixture neighborhoods, their completion numbers, the given streets and an empty label feed.
 * @param {import('@playwright/test').BrowserContext} context
 * @param {{lat: number, lng: number}} center - The city's center.
 * @param {object} [options]
 * @param {object[]} [options.streets=[]] - Street features for `/contribution/streets/all`.
 * @param {object[]} [options.neighborhoods=NEIGHBORHOODS] - The city's neighborhoods.
 * @returns {Promise<URL[]>} The label feed requests made so far, growing as the page makes more.
 */
async function serveCity(context, center, {streets = [], neighborhoods = NEIGHBORHOODS} = {}) {
  const half = SIDE / 2;
  const regions = neighborhoods.map((n) => {
    const [lng, lat] = n.at ?? middleOf(center, n);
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
  const rates = neighborhoods.map((n) => ({
    region_id: n.region_id, name: n.name, total_distance_m: TOTAL_M, completed_distance_m: TOTAL_M * n.rate,
    outdated_distance_m: n.outdated, current_imagery_distance_m: TOTAL_M * n.rate - n.outdated, rate: n.rate,
    explored_percent: n.percent, needs_exploring: n.needsExploring, current_imagery_percent: n.currentPercent,
    needs_current_imagery: n.currentPercent < 100, report_url: `/report/neighborhood/${n.region_id}`,
    label_point: labelPointOf(n.at ?? middleOf(center, n)),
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
/** The card's Explore or report button. */
/** A bar's numbers on the open card, by what it counts: "64% · 4.0 / 6.2 mi". */
const cardValue = (page, measure) => card(page).locator(`#ps-region-card-${measure}-value`);
/** The sidebar's "Show progress for" group, and its two radios by name. */
const measureGroup = (page) => page.getByRole('group', {name: 'Show progress for'});
const allExplored = (page) => measureGroup(page).getByRole('radio', {name: 'All explored streets'});
const currentOnly = (page) => measureGroup(page).getByRole('radio', {name: 'Streets on current imagery'});
const explanation = (page) => page.locator('#ps-tooltip');
const cardButton = (page, kind) => card(page).locator(`.ps-region-card__cta[data-card-action="${kind}"]`);
const filled = /\bbutton--primary\b/;
const outlined = /\bbutton--secondary\b/;
const list = (page) => page.locator('.ps-region-progress__list');
const findField = (page) => page.locator('#labelmap-progress-find');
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
    // What is left to explore, least explored first. Cedar Flats is explored: its streets on older imagery are
    // the other measure's business.
    await expect(rows(page).locator('.ps-region-progress__name')).toHaveText(['Alder Row', 'Birch Hill']);
    await expect(rows(page).locator('.ps-region-progress__percent')).toHaveText(['20%', '64%']);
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

    await expect(rows(page)).toHaveCount(2);
    await expect(rows(page).filter({hasText: 'Dogwood Court'})).toHaveCount(0);
    const {x, y} = await restPointerOn(page, middleOf(center, dogwood));
    await expect(tooltip(page)).toHaveText('Dogwood Court · 100% explored');
    await page.mouse.click(x, y);
    // Both lengths read as the whole neighborhood: the two meters are under the tenth the card shows.
    await expect(cardValue(page, 'explored')).toHaveText(/^100% · ([\d.]+) \/ \1 (mi|km)$/);
    await expect(cardValue(page, 'current')).toHaveText(/^100% · ([\d.]+) \/ \1 (mi|km)$/);
    await expect(card(page).locator('.ps-region-card__left')).toHaveText('Every street here is explored.');
    // Nothing is left to invite anyone to, so the report is the filled button and Explore the outlined one.
    await expect(cardButton(page, 'report')).toHaveClass(filled);
    await expect(cardButton(page, 'explore')).toHaveClass(outlined);
  });

  test('an explored neighborhood with streets on older imagery shows both counts, as two bars on one scale', async ({
    page, context,
  }) => {
    await serveCity(context, center);
    await openLabelMap(page, center, 'view=progress');

    await expect(page.locator('.ps-region-legend .ps-map-legend__title')).toHaveText('Streets explored');
    // Explored, so not in the list while all explored streets count: opened from the map.
    await expect(rows(page).filter({hasText: 'Cedar Flats'})).toHaveCount(0);
    const cedar = await pixelOf(page, middleOf(center, NEIGHBORHOODS[2]));
    await page.mouse.click(cedar.x, cedar.y);
    await expect(card(page).locator('.ps-region-card__name')).toHaveText('Cedar Flats');

    // Explored leads; under it, the part of that on current imagery. Each reads against the same total.
    await expect(card(page).locator('.ps-region-card__measure > span:first-child'))
      .toHaveText(['Explored', 'On current imagery']);
    const numbers = async (measure) => {
      const [, percent, covered, total, unit] = (await cardValue(page, measure).innerText())
        .match(/^(\d+)% · ([\d.]+) \/ ([\d.]+) (mi|km)$/);
      return {percent: Number(percent), covered: Number(covered), total: Number(total), unit};
    };
    const [explored, current] = [await numbers('explored'), await numbers('current')];
    expect(explored).toMatchObject({percent: 100, covered: explored.total});
    expect(current).toMatchObject({percent: 10, total: explored.total, unit: explored.unit});
    expect(current.covered / current.total).toBeCloseTo(0.1, 1);
    // The bars are drawn to those percents, over one width.
    const bars = await card(page).locator('.ps-region-card__bar').evaluateAll((els) => els.map((el) => ({
      measure: el.dataset.measure, width: el.getBoundingClientRect().width,
      covered: el.querySelector('.ps-region-card__part--covered')?.getBoundingClientRect().width ?? 0,
    })));
    expect(bars.map((bar) => bar.measure)).toEqual(['explored', 'current']);
    expect(bars[0].width).toBe(bars[1].width);
    expect(bars[0].covered).toBeCloseTo(bars[0].width, 0);
    expect(bars[1].covered / bars[1].width).toBeGreaterThan(0.05);
    expect(bars[1].covered / bars[1].width).toBeLessThan(0.15);
    // No number is cut short, and none spills out of the card.
    const fits = await card(page).evaluate((el) => [...el.querySelectorAll('.ps-region-card__value')].every((value) => (
      value.scrollWidth <= value.clientWidth
      && value.getBoundingClientRect().right <= el.getBoundingClientRect().right + 1)));
    expect(fits).toBe(true);
    // Plain words only: nothing here calls a street outdated, or asks for a re-audit.
    await expect(page.locator('.ps-region-progress')).not.toContainText(/outdated|re-check|up to date|re-audit/i);
    await expect(card(page)).not.toContainText(/outdated|re-check|up to date|re-audit/i);
  });

  test('"Show progress for" recounts the map and the list, leaves the card alone, and says what it means', async ({
    page, context,
  }) => {
    await serveCity(context, center);
    const activities = [];
    page.on('request', (request) => {
      if (request.url().endsWith('/userapi/logWebpageActivity')) activities.push(JSON.parse(request.postData()));
    });
    await openLabelMap(page, center, 'view=progress', 12.5);
    const legend = page.locator('.ps-region-legend');
    const names = () => rows(page).locator('.ps-region-progress__name').allInnerTexts();
    /** What the map shades by, and the percents it writes on the neighborhoods. */
    const drawn = () => page.evaluate(() => {
      const map = window.map.map;
      const [percents, at] = [{}, {}];
      for (const f of map.querySourceFeatures('region-progress-labels')) {
        percents[f.properties.name] = f.properties.label_percent;
        at[f.properties.name] = f.geometry.coordinates;
      }
      return {shadedBy: map.getPaintProperty('region-polygons', 'fill-color')[3][2][1], percents, at};
    });

    // Every explored street counts until the reader chooses otherwise.
    await expect(allExplored(page)).toBeChecked();
    await expect(currentOnly(page)).not.toBeChecked();
    expect(await names()).toEqual(['Alder Row', 'Birch Hill']);
    await expect.poll(drawn).toMatchObject({shadedBy: 'explored_percent', percents: {'Cedar Flats': '100%'}});
    // Each label hangs on the point the backend sent for it, not on a middle the page worked out.
    const [lng, lat] = labelPointOf(middleOf(center, NEIGHBORHOODS[2]));
    const cedarLabel = (await drawn()).at['Cedar Flats'];
    expect(cedarLabel[0]).toBeCloseTo(lng, 3);
    expect(cedarLabel[1]).toBeCloseTo(lat, 3);
    // Opened from the map, which stays where it is with every neighborhood's percent in view.
    const cedar = await pixelOf(page, middleOf(center, NEIGHBORHOODS[2]));
    await page.mouse.click(cedar.x, cedar.y);
    await expect(card(page).locator('.ps-region-card__name')).toHaveText('Cedar Flats');
    await expect(card(page).locator('.ps-region-card__bar').first()).toHaveAttribute('data-measure', 'explored');
    await expect(cardButton(page, 'report')).toHaveClass(filled);

    // From the keyboard: the group is one tab stop, and an arrow key moves to the other option and chooses it.
    await allExplored(page).focus();
    await page.keyboard.press('ArrowDown');
    await expect(currentOnly(page)).toBeChecked();
    await expect(currentOnly(page)).toBeFocused();
    await expect(legend.locator('.ps-map-legend__title')).toHaveText('Explored on current imagery');
    // Cedar Flats is explored, but nine tenths of it on older imagery: by this count it needs help most.
    expect(await names()).toEqual(['Cedar Flats', 'Alder Row', 'Birch Hill']);
    await expect(rows(page).locator('.ps-region-progress__percent')).toHaveText(['10%', '20%', '50%']);
    await expect(rows(page).first()).toHaveAccessibleName(/^Cedar Flats, 10% explored on current imagery, .* left$/);
    await expect.poll(drawn).toMatchObject({
      shadedBy: 'current_imagery_percent',
      percents: {'Cedar Flats': '10%', 'Birch Hill': '50%', 'Dogwood Court': '100%'},
    });
    // The open card is the card it was: both counts, in the same order, the same button filled.
    await expect(card(page).locator('.ps-region-card__measure > span:first-child'))
      .toHaveText(['Explored', 'On current imagery']);
    await expect(cardButton(page, 'report')).toHaveClass(filled);
    await expect(page).toHaveURL(/[?&]current=1(&|$)/);
    await expect.poll(() => activities).toContain('Click_module=LabelMapProgress_Measure_measure=current');
    // The legend only explains the colors, over the zoom buttons and against the same edge.
    await expect(legend.locator('input, [role="button"]')).toHaveCount(0);
    const corner = await page.evaluate(() => {
      const box = (selector) => document.querySelector(selector).getBoundingClientRect();
      const [key, zoom] = [box('.ps-region-legend'), box('.maplibregl-ctrl-top-right .maplibregl-ctrl-group')];
      return {keyBottom: key.bottom, keyWidth: key.width, zoomTop: zoom.top, zoomRight: zoom.right, keyRight: key.right};
    });
    expect(corner.zoomTop).toBeGreaterThan(corner.keyBottom);
    expect(corner.zoomRight).toBe(corner.keyRight);
    expect(corner.keyWidth).toBeLessThanOrEqual(240);

    // The "i" beside the second option: a press pins the explanation open, and Escape closes it and nothing else.
    const info = measureGroup(page).getByRole('button', {name: 'About current imagery'});
    await expect(info).toHaveAttribute('aria-expanded', 'false');
    await info.click();
    await expect(explanation(page)).toBeVisible();
    await expect(explanation(page)).toContainText('excluding streets explored only with older imagery');
    await expect(info).toHaveAttribute('aria-expanded', 'true');
    await page.keyboard.press('Escape');
    await expect(explanation(page)).toBeHidden();
    await expect(info).toHaveAttribute('aria-expanded', 'false');
    await expect(card(page)).toBeVisible();
    // The same explanation from the card's own "i", reached with the keyboard.
    const cardInfo = card(page).getByRole('button', {name: 'About current imagery'});
    await cardInfo.focus();
    await expect(explanation(page)).toBeVisible();
    // Under the "i", so the neighborhood's name over it stays readable.
    const [tip, name] = [await explanation(page).boundingBox(), await card(page).locator('.ps-region-card__name').boundingBox()];
    expect(tip.y).toBeGreaterThan(name.y + name.height);
    await page.keyboard.press('Enter');
    await expect(cardInfo).toHaveAttribute('aria-expanded', 'true');
    await page.keyboard.press('Escape');
    await expect(explanation(page)).toBeHidden();
    await expect(card(page)).toBeVisible();
    await expect(cardInfo).toBeFocused();

    // The first option again: everything goes back, and the link forgets it.
    await allExplored(page).check();
    await expect(legend.locator('.ps-map-legend__title')).toHaveText('Streets explored');
    expect(await names()).toEqual(['Alder Row', 'Birch Hill']);
    await expect(page).not.toHaveURL(/[?&]current=/);
    await expect.poll(() => activities).toContain('Click_module=LabelMapProgress_Measure_measure=explored');
  });

  test('a link that counts only current imagery opens that way', async ({page, context}) => {
    await serveCity(context, center);
    await openLabelMap(page, center, 'view=progress&current=1&regionId=103', 12.5);

    await expect(currentOnly(page)).toBeChecked();
    await expect(page.locator('.ps-region-legend .ps-map-legend__title')).toHaveText('Explored on current imagery');
    await expect(rows(page).locator('.ps-region-progress__name'))
      .toHaveText(['Cedar Flats', 'Alder Row', 'Birch Hill']);
    await expect(card(page).locator('.ps-region-card__bar').first()).toHaveAttribute('data-measure', 'explored');
    await expect(cardValue(page, 'current')).toHaveText(/^10% · /);
    // The sidebar rewrites its own part of the link when a Streets row changes, and leaves the choice in it.
    await page.locator('label[for="audited-street"]').click();
    await expect(page).toHaveURL(/[?&]streets=/);
    await expect(page).toHaveURL(/[?&]current=1(&|$)/);
    await expect(page).toHaveURL(/[?&]regionId=103(&|$)/);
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
      const [key, zoom] = [box('.ps-region-legend'), box('.maplibregl-ctrl-top-right .maplibregl-ctrl-group')];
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
    await expect(cardValue(page, 'explored')).toHaveText(/^64% · /);
    await expect(rows(page).nth(1)).toHaveAttribute('aria-current', 'true');
    await expect(page).toHaveURL(/[?&]regionId=102/);
    // Focus is on the way into Explore, whose address is read and never followed (it would build a panorama).
    const cta = cardButton(page, 'explore');
    await expect(cta).toBeFocused();
    await expect(cta).toHaveAttribute('href', '/explore?regionId=102');
    await expect(cta).toHaveText('Explore');
    await expect(cta).toHaveAccessibleName('Explore: Birch Hill');
    await expect(cta).toHaveClass(filled);
    // The card sits clear of the panel it was opened from.
    const cardBox = await page.locator('.ps-region-card-popup').boundingBox();
    const panelBox = await page.locator('#filter-sidebar').boundingBox();
    expect(cardBox.x).toBeGreaterThanOrEqual(panelBox.x + panelBox.width);

    // Then the neighborhood's report beside it, then the close button: reading order.
    await page.keyboard.press('Tab');
    const report = cardButton(page, 'report');
    await expect(report).toBeFocused();
    await expect(report).toHaveText('View report');
    await expect(report).toHaveAccessibleName('View report: Birch Hill');
    await expect(report).toHaveAttribute('href', '/report/neighborhood/102');
    await expect(report).toHaveClass(outlined);
    // Side by side, the same height, and full-size targets (WCAG 2.5.8).
    const [exploreBox, reportBox] = [await cta.boundingBox(), await report.boundingBox()];
    expect(reportBox.y).toBe(exploreBox.y);
    expect(reportBox.height).toBe(exploreBox.height);
    expect(reportBox.x).toBeGreaterThan(exploreBox.x + exploreBox.width);
    expect(exploreBox.height).toBeGreaterThanOrEqual(24);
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
    // Fully explored, most of it with newer imagery: the report is the filled button, and Explore keeps its place.
    await expect(cardButton(page, 'report')).toHaveClass(filled);
    await expect(cardButton(page, 'report')).toHaveAttribute('href', '/report/neighborhood/103');
    await expect(cardButton(page, 'explore')).toHaveClass(outlined);
    await expect(cardButton(page, 'explore')).toHaveAttribute('href', '/explore?regionId=103');
    const [explore, report] = [
      await cardButton(page, 'explore').boundingBox(), await cardButton(page, 'report').boundingBox(),
    ];
    expect(explore.x).toBeLessThan(report.x);
    expect(explore.y).toBe(report.y);
  });

  test('the report button leads to the neighborhood\'s report, and logs which way the card offered it', async ({
    page, context,
  }) => {
    await serveCity(context, center);
    // A stand-in for the report: this case is about the way to it, and the report has its own spec.
    await context.route('**/report/neighborhood/**', (route) => route.fulfill({
      contentType: 'text/html', body: '<!doctype html><title>Report</title><h1>Report</h1>',
    }));
    const activities = [];
    page.on('request', (request) => {
      if (request.url().endsWith('/userapi/logWebpageActivity')) activities.push(JSON.parse(request.postData()));
    });
    await openLabelMap(page, center, 'view=progress');
    await rows(page).nth(1).click();
    await expect(cardButton(page, 'report')).toBeVisible();

    await cardButton(page, 'report').click();
    await expect(page).toHaveURL(/\/report\/neighborhood\/102$/);
    expect(activities).toContain('Click_module=LabelMapProgress_Report_regionId=102_as=secondary');
  });

  test.describe('on a phone', () => {
    test.use({
      viewport: {width: 390, height: 780}, hasTouch: true, isMobile: true,
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) '
        + 'Version/17.0 Mobile/15E148 Safari/604.1',
    });

    test('the card offers the report, and says where exploring happens', async ({page, context}) => {
      await serveCity(context, center);
      const response = await page.goto('/labelMap?view=progress&regionId=102');
      expect(response.status()).toBeLessThan(400);
      await waitForAppReady(page);

      await expect(card(page).locator('.ps-region-card__name')).toHaveText('Birch Hill');
      await expect(cardButton(page, 'report')).toHaveText('View report');
      await expect(cardButton(page, 'report')).toHaveClass(filled);
      await expect(cardButton(page, 'report')).toHaveAttribute('href', '/report/neighborhood/102');
      await expect(cardButton(page, 'explore')).toHaveCount(0);
      await expect(card(page).locator('.ps-region-card__note')).toBeVisible();
    });

    test('a tap on the "i" beside "current imagery" opens its explanation, and a second tap closes it', async ({
      page, context,
    }) => {
      await serveCity(context, center);
      const response = await page.goto('/labelMap?view=progress&regionId=102');
      expect(response.status()).toBeLessThan(400);
      await waitForAppReady(page);

      const info = card(page).getByRole('button', {name: 'About current imagery'});
      await info.tap();
      await expect(explanation(page)).toBeVisible();
      await expect(info).toHaveAttribute('aria-expanded', 'true');
      // Whole on the screen, where a finger cannot scroll a fixed card into view.
      const box = await explanation(page).boundingBox();
      const screen = page.viewportSize();
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(screen.width);
      expect(box.y + box.height).toBeLessThanOrEqual(screen.height);
      await info.tap();
      await expect(explanation(page)).toBeHidden();
      await expect(info).toHaveAttribute('aria-expanded', 'false');
    });
  });

  test.describe('in a city of 150 neighborhoods', () => {
    test('the list stays five rows, then opens into a box that scrolls with the Streets rows still in reach', async ({
      page, context, consoleErrors,
    }) => {
      await serveCity(context, center, {neighborhoods: bigCity(center)});
      await openLabelMap(page, center, 'view=progress');

      await expect(rows(page)).toHaveCount(5);
      const more = page.locator('.ps-region-progress__more');
      // The 105 with streets left to explore; the 45 explored ones are not listed.
      await expect(more).toHaveText('Show all 105');
      await more.click();
      await expect(rows(page)).toHaveCount(105);
      await expect(rows(page).nth(5)).toBeFocused();

      // About ten rows tall however many rows it holds, with a fade where rows are out of sight.
      const box = await list(page).evaluate((el) => ({
        height: el.clientHeight, rows: el.scrollHeight, row: el.querySelector('li').offsetHeight,
      }));
      expect(box.rows).toBeGreaterThan(box.height * 10);
      expect(Math.round(box.height / box.row)).toBe(10);
      await expect(list(page)).toHaveAttribute('data-more-below', '');
      await expect(list(page)).not.toHaveAttribute('data-more-above', '');
      // The panel has grown by the box, not by 105 rows: the Streets rows are a short scroll away at most.
      const overflow = await page.locator('#filter-sidebar').evaluate((el) => el.scrollHeight - el.clientHeight);
      expect(overflow).toBeLessThan(box.height);
      const streets = page.locator('#filter-sidebar [data-i18n="labelmap:streets"]');
      await streets.scrollIntoViewIfNeeded();
      await expect(streets).toBeInViewport();

      // The arrows walk the rows, and the box follows the focus; End reaches the last one.
      await page.keyboard.press('ArrowDown');
      await expect(rows(page).nth(6)).toBeFocused();
      await page.keyboard.press('End');
      await expect(rows(page).nth(104)).toBeFocused();
      await expect(rows(page).nth(104)).toBeInViewport();
      await expect(list(page)).toHaveAttribute('data-more-above', '');
      await expect(list(page)).not.toHaveAttribute('data-more-below', '');

      await more.click();
      await expect(rows(page)).toHaveCount(5);
      await expect(more).toBeFocused();
      expect(consoleErrors).toEqual([]);
    });

    test('"Find a neighborhood" looks one up by name, accents and case aside, and keeps the selection marked', async ({
      page, context, consoleErrors,
    }) => {
      await serveCity(context, center, {neighborhoods: bigCity(center)});
      await openLabelMap(page, center, 'view=progress');

      await expect(findField(page)).toBeVisible();
      await expect(page.getByLabel('Find a neighborhood')).toBeVisible();
      // Typed while the list is collapsed: the matches show at once, all ten, in the box that scrolls.
      await findField(page).fill('cote');
      await expect(rows(page)).toHaveCount(10);
      await expect(rows(page).first()).toHaveAccessibleName(/^Côte Park, 8% explored/);
      await expect(page.locator('.ps-region-progress__more')).toBeHidden();
      await expect(page.locator('#labelmap-view-status')).toHaveText('10 neighborhoods match.');
      // A neighborhood with nothing left is found too, which the ranked list never shows.
      const done = rows(page).filter({hasText: 'Côte Terrace'});
      await expect(done).toHaveAccessibleName('Côte Terrace, 100% explored');

      // Down from the field into the matches; Enter opens the card, and the row stays marked as the search narrows.
      await page.keyboard.press('ArrowDown');
      await expect(rows(page).first()).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(card(page).locator('.ps-region-card__name')).toHaveText('Côte Park');
      await findField(page).fill('CÔTE PA');
      await expect(rows(page)).toHaveCount(1);
      await expect(rows(page).first()).toHaveAttribute('aria-current', 'true');

      // No match says so; Escape empties the field without closing the card, and the list is as it was.
      await findField(page).fill('zzz');
      await expect(page.locator('.ps-region-progress__empty')).toHaveText('No neighborhood matches');
      await expect(list(page)).toBeHidden();
      await page.keyboard.press('Escape');
      await expect(findField(page)).toHaveValue('');
      await expect(card(page)).toBeVisible();
      await expect(rows(page)).toHaveCount(5);

      await findField(page).fill('elm');
      await page.locator('.ps-region-progress__find-clear').click();
      await expect(findField(page)).toBeFocused();
      await expect(findField(page)).toHaveValue('');
      await expect(page.locator('.ps-region-progress__find-clear')).toBeHidden();
      expect(consoleErrors).toEqual([]);
    });

    test('the panel with a search in it meets WCAG 2.1 AA and the structure rules', async ({page, context}) => {
      await serveCity(context, center, {neighborhoods: bigCity(center)});
      await openLabelMap(page, center, 'view=progress');
      await findField(page).fill('hill');
      await expect(rows(page)).toHaveCount(15);

      const results = await new AxeBuilder({page}).options(AXE_OPTIONS).analyze();
      const {blocking} = partitionViolations('/labelMap', results.violations);
      expect(formatViolations(blocking)).toEqual([]);
    });
  });

  test('a city small enough to scan has no "Find a neighborhood" field', async ({page, context}) => {
    await serveCity(context, center);
    await openLabelMap(page, center, 'view=progress');
    await expect(findField(page)).toBeHidden();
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
    await expect(cardButton(page, 'explore')).not.toBeFocused();
    await expect(cardButton(page, 'report')).not.toBeFocused();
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

  test('the Progress view and its open card meet WCAG 2.1 AA and the structure rules', async ({page, context}) => {
    await serveCity(context, center);
    await openLabelMap(page, center, 'view=progress');
    await rows(page).first().focus();
    await page.keyboard.press('Enter');
    await expect(card(page)).toBeVisible();
    await currentOnly(page).check();
    await expect(page.locator('.ps-region-legend .ps-map-legend__title')).toHaveText('Explored on current imagery');

    const results = await new AxeBuilder({page}).options(AXE_OPTIONS).analyze();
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
