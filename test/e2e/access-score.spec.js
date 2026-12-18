/**
 * Behavior tests for the AccessScore tool (/accessScore, #5217): the page scores the streets it is given, a slider
 * move re-scores them without a server round trip, the unit switch swaps the layers, and the insights dock's
 * histogram brush, rank list, and URL state stay linked to the map.
 *
 * The data feeds are intercepted with the three-street fixture in fixtures/accessScoreStubs.js. The pages.spec.js
 * smoke test covers the unstubbed load.
 */
const {test, expect, stubMapbox, stubMapBaseLayers, waitForAppReady} = require('./fixtures');
const {streetsFixture, clustersFixture, VALIDATIONS, stubFeeds, stubTwoRegions, stubGradient, stubRegionGrades,
  waitForTool} = require('./fixtures/accessScoreStubs');

/** What the neighborhoods are painted by: the fill expression as text, and the ids under the hatch. */
const regionPaint = (page) => page.evaluate(() => {
  const {map} = window.accessScore;
  return {
    fill: JSON.stringify(map.getPaintProperty('acs-regions-fill', 'fill-color')),
    hatched: map.getFilter('acs-regions-hatch')[2][1],
  };
});

/**
 * Hovers a neighborhood. The stubbed style draws nothing hit-testable, so the map is told what lies under the pointer
 * and handed the event MapLibre would raise.
 */
const hoverRegion = (page, id) => page.evaluate((regionId) => {
  const {map} = window.accessScore;
  map.queryRenderedFeatures = (_point, options) => {
    const layers = [options?.layers ?? options?.target ?? []].flat();
    return layers.includes('acs-regions-fill') ? [{id: regionId, properties: {region_id: regionId}}] : [];
  };
  const lngLat = map.getCenter();
  map.fire('mousemove', {lngLat, point: map.project(lngLat)});
}, id);

const scoreOf = (page, id) => page.evaluate((streetId) => {
  const s = window.accessScore.model.explainStreet(streetId);
  return s.score;
}, id);

/** A feature's `dim` feature-state after the map view's next frame, read as the paint expressions see it. */
const dimOf = (page, source, id) => page.evaluate(([src, fid]) => new Promise((resolve) => {
  requestAnimationFrame(() => requestAnimationFrame(() =>
    resolve(window.accessScore.map.getFeatureState({source: src, id: fid}).dim === true)));
}), [source, id]);

/** Every City Report link as [path and query, text], in page order: the sidebar's, then the dock's. */
const cityReportLinks = (page) => page.locator('[data-acs-city-report]')
  .evaluateAll((links) => links.map((a) => [a.pathname + a.search, a.textContent]));

/**
 * Every activity the page logs from here on, as the posted strings.
 * @param {import('@playwright/test').Page} page - The page to listen on.
 * @returns {string[]} Filled as requests go out.
 */
const logActivities = (page) => {
  const activities = [];
  page.on('request', (request) => {
    if (request.url().endsWith('/userapi/logWebpageActivity')) activities.push(JSON.parse(request.postData()));
  });
  return activities;
};

/**
 * Whether a neighborhood of stubRegionGrades lies inside the map the reader can see: the map's box, short of the
 * panel at its right and the dock at its foot.
 * @param {import('@playwright/test').Page} page - The page.
 * @param {number} regionId - 1, 2 or 3; each is 0.02° square, side by side from -74.02.
 * @returns {Promise<boolean>} True when all four corners are in view.
 */
const regionInView = (page, regionId) => page.evaluate((id) => {
  const {map} = window.accessScore;
  if (map.isMoving()) return false;
  const west = -74.02 + (id - 1) * 0.02;
  const box = map.getContainer().getBoundingClientRect();
  const panel = document.getElementById('acs-panel');
  const right = panel.hidden ? box.right : Math.min(box.right, panel.getBoundingClientRect().left);
  const bottom = Math.min(box.bottom, document.getElementById('acs-dock').getBoundingClientRect().top);
  return [[west, 40.87], [west + 0.02, 40.89]].every(([lng, lat]) => {
    const pt = map.project([lng, lat]);
    const [x, y] = [box.left + pt.x, box.top + pt.y];
    return x >= box.left - 1 && x <= right + 1 && y >= box.top - 1 && y <= bottom + 1;
  });
}, regionId);

const urlParam = (page, name) => page.evaluate((n) => new URL(window.location.href).searchParams.get(n), name);

/**
 * Stands in for picking a search suggestion. `retrieve` is the event Search JS fires with the chosen feature and is
 * the whole contract between the SDK and our code — typing into the box instead would exercise Mapbox's network
 * protocol (which stubMapbox answers 204 for), not the pin behavior under test. The value is set first, as the SDK
 * does, so its own ✕ shows.
 */
const selectPlace = (page) => page.evaluate(() => {
  const box = document.querySelector('mapbox-search-box');
  box.value = 'Fixture Library';
  // The SDK only re-evaluates its ✕'s visibility around a request; an input event starts one (stubbed to 204).
  box.querySelector('input[role="combobox"]').dispatchEvent(new Event('input', {bubbles: true}));
  box.dispatchEvent(new CustomEvent('retrieve', {
    detail: {features: [{
      geometry: {type: 'Point', coordinates: [-74.0105, 40.8805]},
      properties: {name: 'Fixture Library', full_address: '1 Cedar Ln, Teaneck, NJ 07666'},
    }]},
  }));
});

test.describe('/accessScore', () => {
  test.beforeEach(async ({context}) => {
    await stubMapbox(context);
    await stubMapBaseLayers(context);
    await stubFeeds(context);
  });

  test('scores the fixture streets on load and writes them into the map as feature-state', async ({page}) => {
    await page.goto('/accessScore');
    await waitForAppReady(page);
    await waitForTool(page);

    // Two good curb ramps: sigmoid(1.5) ≈ 0.818; two severe obstacles: sigmoid(−2) ≈ 0.119; unaudited: none.
    expect(await scoreOf(page, 1)).toBeCloseTo(0.8176, 3);
    expect(await scoreOf(page, 2)).toBeCloseTo(0.1192, 3);
    expect(await scoreOf(page, 3)).toBeNull();

    const state = await page.evaluate(() => {
      const {map} = window.accessScore;
      return new Promise((resolve) => requestAnimationFrame(() => resolve({
        one: map.getFeatureState({source: 'acs-streets', id: 1}).score,
        three: map.getFeatureState({source: 'acs-streets', id: 3}).score,
      })));
    });
    expect(state.one).toBeCloseTo(0.8176, 3);
    expect(state.three).toBeUndefined();

    // The sidebar rendered one slider per scored type, in the engine's order, and the drawer is live.
    await expect(page.locator('#acs-weights input[type="range"]')).toHaveCount(7);
    await expect(page.locator('#acs-weights .ps-weight').first()).toHaveAttribute('data-type', 'CurbRamp');
    await expect(page.locator('#filter-sidebar')).not.toHaveClass(/filter-sidebar--loading/);
  });

  test('a sidebar "i" is a short-named button whose explanation is its pinnable card (#6230)', async ({page}) => {
    await page.goto('/accessScore');
    await waitForAppReady(page);
    await waitForTool(page);
    const info = page.locator('.acs-check-row:has(#acs-show-clusters) .acs-info');
    await expect(info).toHaveAttribute('role', 'button');
    await expect(info).toHaveAttribute('aria-label', 'More information');
    await expect(info).toHaveAttribute('data-ps-tooltip', /built on these sidewalk label clusters/);
    await expect(info).toHaveAttribute('data-ps-tooltip-pinnable', '');
  });

  test('a weight slider re-scores in the browser and marks the weights custom', async ({page, context, consoleErrors}) => {
    const scoreRequests = [];
    await context.route('**/v3/api/accessScoreStreets*', (route) => {
      scoreRequests.push(route.request().url());
      return route.fulfill({json: streetsFixture()});
    });
    await page.goto('/accessScore');
    await waitForAppReady(page);
    await waitForTool(page);
    const requestsAfterLoad = scoreRequests.length;

    // The sliders start folded away; a link with custom weights opens the fold itself (checked below).
    const fold = page.locator('#acs-weights-toggle');
    await expect(fold).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('#acs-weights')).toBeHidden();
    await fold.click();
    await expect(fold).toHaveAttribute('aria-expanded', 'true');

    // Zero the curb-ramp weight: street 1 falls to the neutral 0.5.
    await page.locator('#acs-weight-CurbRamp').fill('0');
    await page.locator('#acs-weight-CurbRamp').dispatchEvent('input');
    await page.locator('#acs-weight-CurbRamp').dispatchEvent('change');
    expect(await scoreOf(page, 1)).toBeCloseTo(0.5, 6);
    await expect(page.locator('#acs-reset')).toBeVisible();
    await expect(page.locator('#acs-weights-summary')).toHaveText('Custom');
    expect(scoreRequests.length).toBe(requestsAfterLoad);

    // The URL carries the custom weights, so the view is shareable.
    await expect.poll(() => page.evaluate(() => new URL(window.location.href).searchParams.get('w')))
      .toContain('CurbRamp:0');

    // Reset restores the engine's weights, the score, and drops the weights from the URL.
    await page.locator('#acs-reset').click();
    expect(await scoreOf(page, 1)).toBeCloseTo(0.8176, 3);
    await expect(page.locator('#acs-reset')).toBeHidden();
    await expect(page.locator('#acs-weights-summary')).toBeEmpty();
    await expect.poll(() => page.evaluate(() => new URL(window.location.href).searchParams.has('w'))).toBe(false);

    await page.goto('/accessScore?w=CurbRamp:0');
    await waitForAppReady(page);
    await waitForTool(page);
    await expect(page.locator('#acs-weights-toggle')).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('#acs-weights')).toBeVisible();
    // The fold's click reports no state; the page must not try to apply one.
    expect(consoleErrors).toEqual([]);
  });

  test('switching to regions shows the choropleth and rolls the streets up', async ({page}) => {
    await page.goto('/accessScore');
    await waitForAppReady(page);
    await waitForTool(page);

    await page.locator('input[name="acs-unit"][value="regions"]').check();
    const visibility = await page.evaluate(() => ({
      fill: window.accessScore.map.getLayoutProperty('acs-regions-fill', 'visibility'),
      streets: window.accessScore.map.getLayoutProperty('acs-streets', 'visibility'),
    }));
    expect(visibility).toEqual({fill: 'visible', streets: 'none'});

    const region = await page.evaluate(() => window.accessScore.model.explainRegion(1));
    // Length-weighted mean of the two audited 100 m streets.
    expect(region.score).toBeCloseTo((0.8176 + 0.1192) / 2, 3);
    expect(region.belowFloor).toBe(false);
    // The unaudited-streets toggle only means something for streets, so it steps aside here.
    await expect(page.locator('#acs-street-options')).toBeHidden();
  });

  test('brushing the histogram dims the streets outside the range, clears on a second click, and never refetches',
    async ({page, context}) => {
      const scoreRequests = [];
      await context.route('**/v3/api/accessScoreStreets*', (route) => {
        scoreRequests.push(route.request().url());
        return route.fulfill({json: streetsFixture()});
      });
      await page.goto('/accessScore');
      await waitForAppReady(page);
      await waitForTool(page);
      const requestsAfterLoad = scoreRequests.length;

      const bins = page.locator('.acs-histogram__bin');
      await expect(bins).toHaveCount(10);
      // Street 1 scores 0.818 (bin 8) and street 2 scores 0.119 (bin 1): brushing bin 8 keeps 1, dims 2 — and the
      // unaudited street 3 with it.
      await bins.nth(8).click();
      await expect(bins.nth(8)).toHaveAttribute('aria-pressed', 'true');
      await expect(bins.nth(1)).toHaveClass(/acs-histogram__bin--out/);
      expect(await dimOf(page, 'acs-streets', 1)).toBe(false);
      expect(await dimOf(page, 'acs-streets', 2)).toBe(true);
      expect(await dimOf(page, 'acs-streets', 3)).toBe(true);
      await expect(page.locator('#acs-dock-brush')).toBeVisible();
      await expect.poll(() => urlParam(page, 'b')).toBe('80-90');

      // What's here is counted over the brush: only street 1's two curb ramps remain, both rated good.
      const ramps = page.locator('.acs-whats-here__row[data-type="CurbRamp"]');
      await expect(ramps.locator('.acs-whats-here__count')).toHaveText('2');
      await expect(ramps.locator('.acs-whats-here__segment[data-bucket="1"]')).toBeVisible();
      await expect(page.locator('.acs-whats-here__row[data-type="Obstacle"] .acs-whats-here__count')).toHaveText('0');
      await expect(page.locator('.acs-whats-here__caption')).toHaveText('citywide · scores 80–90');

      await bins.nth(8).click();
      await expect(bins.nth(8)).toHaveAttribute('aria-pressed', 'false');
      // The pointer still rests on the bin, and a hovered bin dims the map on its own; leave it first.
      await page.mouse.move(5, 5);
      expect(await dimOf(page, 'acs-streets', 2)).toBe(false);
      await expect(page.locator('#acs-dock-brush')).toBeHidden();
      await expect.poll(() => urlParam(page, 'b')).toBeNull();

      // Keyboard: Enter on a focused bin brushes it, Escape clears it.
      await bins.nth(1).focus();
      await page.keyboard.press('Enter');
      await expect(bins.nth(1)).toHaveAttribute('aria-pressed', 'true');
      expect(await dimOf(page, 'acs-streets', 1)).toBe(true);
      await page.keyboard.press('Escape');
      await expect(bins.nth(1)).toHaveAttribute('aria-pressed', 'false');

      // The brush is browser-side arithmetic, like the sliders.
      expect(scoreRequests.length).toBe(requestsAfterLoad);
    });

  test('in the regions unit the brush dims regions, a rank click selects and flies, and the selection marks the histogram',
    async ({page}) => {
      await stubTwoRegions(page);
      await page.goto('/accessScore');
      await waitForAppReady(page);
      await waitForTool(page);
      await page.locator('input[name="acs-unit"][value="regions"]').check();

      // The region scores 0.468 (bin 4): a brush on bin 1 dims it, one on bin 4 keeps it.
      const bins = page.locator('.acs-histogram__bin');
      await bins.nth(1).click();
      expect(await dimOf(page, 'acs-regions', 1)).toBe(true);
      await bins.nth(4).click();
      expect(await dimOf(page, 'acs-regions', 1)).toBe(false);
      await page.locator('#acs-dock-brush-clear').click();

      const row = page.locator('.acs-rank__row').first();
      await expect(row).toContainText('Fixture');
      const zoomBefore = await page.evaluate(() => window.accessScore.map.getZoom());
      await row.click();
      await expect(row).toHaveAttribute('aria-current', 'true');
      // The panel folds the dock as it opens; the rank list and histogram are a toggle away.
      const toggle = page.locator('#acs-dock-toggle');
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      const panel = page.locator('#acs-panel');
      await expect(panel).toBeVisible();
      await expect(panel).toHaveAttribute('data-acs-kind', 'region');
      await expect(page.locator('#acs-panel-title')).toHaveText('Fixture');
      await expect(page.locator('#acs-panel-title')).toBeFocused();
      await expect.poll(() => urlParam(page, 'sel')).toBe('1');
      await expect.poll(() => page.evaluate(() => window.accessScore.map.getZoom())).not.toBe(zoomBefore);
      await expect(page.locator('.acs-popup')).toHaveCount(0);
      await expect(panel.locator('[data-acs-hop="ExploreHere"]')).toBeVisible();
      const report = panel.locator('[data-acs-hop="OpenReport_value=neighborhood"]');
      await expect(report).toHaveText('Open report');
      await expect(report).toHaveAttribute('href', '/report/neighborhood/1');
      // Selection marks; it does not filter: the histogram stays city-wide with a caret at the region's score.
      await toggle.click();
      const caret = page.locator('.acs-histogram__caret--selection');
      await expect(caret).toBeVisible();
      expect(Number.parseFloat(await caret.evaluate((el) => el.style.left))).toBeCloseTo(46.8, 0);
      await expect(page.locator('.acs-histogram__bin[aria-pressed="true"]')).toHaveCount(0);
      // The second region carries no streets, so nothing is left to fade against the selected one.
      expect(await dimOf(page, 'acs-regions', 1)).toBe(false);
    });

  test('both panels\' report links carry the map\'s weights (#6046)', async ({page}) => {
    const report = (weight) => new RegExp(`^/report/neighborhood/1\\?w=(.*%2C)?CurbRamp%3A${weight}(%2C|$)`);
    await page.goto('/accessScore?unit=regions&sel=1&w=CurbRamp:0');
    await waitForAppReady(page);
    await waitForTool(page);
    await expect(page.locator('[data-acs-hop="OpenReport_value=neighborhood"]')).toHaveAttribute('href', report('0'));

    await page.goto('/accessScore?sel=1&w=CurbRamp:0');
    await waitForAppReady(page);
    await waitForTool(page);
    const link = page.locator('[data-acs-hop="OpenReport_value=panel"]');
    await expect(link).toHaveAttribute('href', report('0'));
    await page.locator('#acs-weight-CurbRamp').fill('0.5');
    await expect(link).toHaveAttribute('href', report('0.5'));
  });

  test('the City Report links name standard weights when that page can\'t show the map\'s, and log the click (#6046)',
    async ({page, context}) => {
      await stubTwoRegions(page);
      await stubGradient(context);
      await page.goto('/accessScore?unit=regions');
      await waitForAppReady(page);
      await waitForTool(page);
      expect(await cityReportLinks(page)).toEqual([['/reports', 'City Report'], ['/reports', 'Compare in the City Report']]);

      const sidebarLink = page.locator('.acs-actions [data-acs-city-report]');
      const docsLink = page.locator('.acs-actions a[href*="#scoring-model"]');
      await sidebarLink.scrollIntoViewIfNeeded();
      const [city, docs] = [await sidebarLink.boundingBox(), await docsLink.boundingBox()];
      expect(city.y + city.height).toBeLessThanOrEqual(docs.y + 0.5);

      const caption = page.locator('.acs-rank__caption');
      await expect(caption).toBeVisible();
      const [line, panel, photos] = [await caption.locator('a').boundingBox(),
        await page.locator('.acs-dock__panel--rank').boundingBox(), await page.locator('#acs-dock-photos-title').boundingBox()];
      expect(line.x).toBeGreaterThanOrEqual(panel.x - 0.5);
      expect(line.x + line.width).toBeLessThanOrEqual(panel.x + panel.width + 0.5);
      expect(line.y).toBeGreaterThanOrEqual(panel.y - 0.5);
      expect(line.y + line.height).toBeLessThanOrEqual(panel.y + panel.height + 0.5);
      const apart = line.x + line.width <= photos.x || photos.x + photos.width <= line.x
        || line.y + line.height <= photos.y || photos.y + photos.height <= line.y;
      expect(apart, 'the caption runs into the Photos heading').toBe(true);
      const title = await page.locator('#acs-dock-rank-title').boundingBox();
      expect(line.y).toBeGreaterThanOrEqual(title.y + title.height - 0.5);

      // The streets unit ranks streets, which that report doesn't.
      await page.locator('input[name="acs-unit"][value="streets"]').check();
      await expect(caption).toBeHidden();

      for (const [query, href, names] of [
        ['w=CurbRamp:0', '/reports', ['City Report · standard weights', 'City Report · standard weights']],
        ['gs=w:0', '/reports?gs=w%3A0', ['City Report', 'Compare in the City Report']],
      ]) {
        await page.goto(`/accessScore?unit=regions&${query}`);
        await waitForAppReady(page);
        await waitForTool(page);
        expect(await cityReportLinks(page), query).toEqual(names.map((name) => [href, name]));
      }

      const activities = [];
      page.on('request', (request) => {
        if (request.url().endsWith('/userapi/logWebpageActivity')) activities.push(JSON.parse(request.postData()));
      });
      // The report itself is another suite's to test, and an empty city's server has none to show.
      await page.route((url) => url.pathname === '/reports',
        (route) => route.fulfill({contentType: 'text/html', body: '<!DOCTYPE html><title>City Report</title>'}));
      await sidebarLink.click();
      await page.waitForURL((url) => url.pathname === '/reports' && url.searchParams.get('gs') === 'w:0');
      await expect.poll(() => activities).toContain('Click_module=AccessScore_OpenCityReport_value=sidebar');
    });

  test('a city mapped as one neighborhood drops the rank panel in that unit, keeping the leaderboard (#5419)',
    async ({page}) => {
      await page.goto('/accessScore');
      await waitForAppReady(page);
      await waitForTool(page);

      const panel = page.locator('.acs-dock__panel--rank');
      const body = page.locator('#acs-dock-body');
      await expect(panel).toBeVisible();
      await expect(body).not.toHaveClass(/acs-dock__body--no-rank/);

      await page.locator('input[name="acs-unit"][value="regions"]').check();
      await expect(panel).toBeHidden();
      await expect(body).toHaveClass(/acs-dock__body--no-rank/);
      // The rest of the band is untouched by the missing column.
      await expect(page.locator('#acs-histogram .acs-histogram__bin').first()).toBeVisible();
      await expect(page.locator('#acs-whats-here')).toBeVisible();
      await expect(page.locator('#acs-photos')).toBeVisible();

      await page.locator('input[name="acs-unit"][value="streets"]').check();
      await expect(panel).toBeVisible();
      await expect(body).not.toHaveClass(/acs-dock__body--no-rank/);
      await expect(page.locator('#acs-dock-rank-title')).toHaveText('Streets ranked');
    });

  test('in the streets unit the rank list is the street leaderboard, and a click selects that street (#5223)',
    async ({page}) => {
      await page.goto('/accessScore');
      await waitForAppReady(page);
      await waitForTool(page);
      await expect(page.locator('#acs-dock-rank-title')).toHaveText('Streets ranked');
      const order = page.locator('#acs-rank-order');
      await expect(order).toBeVisible();
      await expect(order).toHaveText('Show worst 20');

      // Best first: the top row outscores the bottom one, and the toggle turns the list around.
      const scores = () => page.locator('.acs-rank__score').allTextContents();
      const asNumbers = (texts) => texts.map((t) => Number.parseFloat(t));
      const best = asNumbers(await scores());
      expect(best).toEqual([...best].sort((a, b) => b - a));
      await order.click();
      await expect(order).toHaveText('Show best 20');
      const worst = asNumbers(await scores());
      expect(worst).toEqual([...worst].sort((a, b) => a - b));
      expect(worst[0]).toBeLessThanOrEqual(best[0]);
      await order.click();

      // A row is the street: clicking it selects that street on the map, panel and URL included (#5748). The band
      // folds to its bar while the panel is open, keeping its legend and the caret at the street's score.
      const row = page.locator('.acs-rank__row').first();
      const zoomBefore = await page.evaluate(() => window.accessScore.map.getZoom());
      const streetId = await row.getAttribute('data-row-id');
      await row.click();
      await expect(row).toHaveAttribute('aria-current', 'true');
      await expect(page.locator('#acs-panel')).toBeVisible();
      await expect(page.locator('#acs-panel-title')).toContainText(`Street ${streetId}`);
      await expect(page.locator('#acs-dock-body')).toBeHidden();
      await expect(page.locator('.acs-dock__strip-caret')).toBeVisible();
      await expect.poll(() => urlParam(page, 'sel')).toBe(streetId);
      await expect.poll(() => page.evaluate(() => window.accessScore.map.getZoom())).not.toBe(zoomBefore);
      // The rows in What's here only read: nothing in them is a button.
      await expect(page.locator('.acs-whats-here__row button')).toHaveCount(0);
      // Closing the panel deselects: the URL and the band follow.
      await page.locator('#acs-panel-close').click();
      await expect(page.locator('#acs-panel')).toBeHidden();
      await expect(page.locator('#acs-dock-body')).toBeVisible();
      await expect.poll(() => urlParam(page, 'sel')).toBeNull();
    });

  test('selecting a street fades the streets outside its region, and the collapsed band keeps the legend',
    async ({page}) => {
      await page.goto('/accessScore');
      await waitForAppReady(page);
      await waitForTool(page);
      // The stubbed style draws no hit-testable line at this zoom, so select through the dock's own entry point.
      await page.evaluate(() => window.accessScore.dock.setSelection({unit: 'streets', id: 1}));
      // Every fixture street is in the one region, so none fades; the caret marks the street's score.
      expect(await dimOf(page, 'acs-streets', 2)).toBe(false);
      const caret = page.locator('.acs-histogram__caret--selection');
      await expect(caret).toBeVisible();
      expect(Number.parseFloat(await caret.evaluate((el) => el.style.left))).toBeCloseTo(81.8, 0);

      await page.locator('#acs-dock-toggle').click();
      await expect(page.locator('#acs-dock-strip')).toBeVisible();
      await expect(page.locator('.acs-dock__strip-caret')).toBeVisible();
      await expect(page.locator('#acs-dock-body')).toBeHidden();

      // The map's own legend sits beside the zoom buttons in every dock state, its caret at the selection's score
      // (the dock's entry point above bypasses the page's select(), so the map view is told directly).
      await page.evaluate(() => window.accessScore.mapView.setSelection({unit: 'streets', id: 1}));
      const legend = page.locator('.ps-map-legend');
      await expect(legend).toBeVisible();
      await expect(legend.locator('.ps-map-legend__swatch--unaudited')).toBeVisible();
      const legendCaret = legend.locator('.ps-map-legend__caret');
      await expect(legendCaret).toBeVisible();
      expect(Number.parseFloat(await legendCaret.evaluate((el) => el.style.left))).toBeCloseTo(81.8, 0);
      const [legendBox, zoomBox] = await Promise.all([
        legend.boundingBox(), page.locator('.maplibregl-ctrl-zoom-in').boundingBox()]);
      expect(legendBox.x + legendBox.width).toBeLessThanOrEqual(zoomBox.x);
      expect(Math.abs(legendBox.y - zoomBox.y)).toBeLessThan(2);
      // In the regions unit the swatch is the hatch, since the no-score case there is the completion floor.
      await page.locator('input[name="acs-unit"][value="regions"]').check({force: true});
      await expect(legend.locator('.ps-map-legend__swatch--hatch')).toBeVisible();
    });

  test('the street panel leads with the verdict, lists what drives the score, and pictures the clusters (#5748)',
    async ({page}) => {
      await page.goto('/accessScore?sel=1');
      await waitForAppReady(page);
      await waitForTool(page);
      const panel = page.locator('#acs-panel');
      await expect(panel).toBeVisible();
      await expect(panel.locator('#acs-panel-title')).toHaveText('Cedar Lane · Street 1');
      await expect(panel.locator('.acs-panel__score')).toHaveText('81.8/ 100');
      await expect(panel.locator('#acs-panel-meta [data-acs-hop="OpenReport_value=panel"]'))
        .toHaveAttribute('href', '/report/neighborhood/1');
      // No prose: the explanation is on the card of the "i" beside the score. The "i" itself has a short name, and
      // psTooltip makes the card its description while it shows (#6230).
      await expect(panel.locator('.acs-panel__sentence')).toHaveCount(0);
      const scoreInfo = panel.locator('.acs-panel__headline .acs-info');
      await expect(scoreInfo).toHaveAttribute('data-ps-tooltip', /averaged with/);
      await expect(scoreInfo).toHaveAttribute('aria-label', 'More information');
      // The stubbed intersections feed is empty: no scored crossing, so the street's score is the block's, and the
      // block is drawn as a bar (the fixture city has no elevation profile) between two grey dots.
      await expect(panel.locator('.acs-panel__block')).toContainText('Block 81.8');
      await expect(panel.locator('.acs-panel__end--start')).toContainText('dead end');
      await expect(panel.locator('.acs-panel__dot--none')).toHaveCount(2);
      await expect(panel.locator('.acs-panel__components--profile')).toHaveCount(0);
      await expect(panel.locator('.acs-row')).toHaveCount(1);
      await expect(panel.locator('.acs-row[data-type="CurbRamp"] .acs-row__effect')).toHaveText('+1.50');
      // A link's selection steals no focus from the document.
      expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
      // The evidence: the fixture's one cluster on street 1, as a tile wearing its effect, with its vote chips live.
      const tile = panel.locator('[data-acs-group="block"] .acs-tile');
      await expect(tile).toHaveCount(1);
      // One Good ramp of the street's two: half the type's +1.50.
      await expect(tile.locator('.acs-tile__effect')).toHaveText('+0.75');
      await expect(tile.locator('.lmc__type')).toHaveText('Curb Ramp');
      await expect(tile.locator('.lmc__image')).toBeVisible();
      const agree = tile.locator('.lmc__vote--agree');
      await agree.click();
      await expect(agree).toHaveAttribute('aria-pressed', 'true');
      await expect.poll(() => VALIDATIONS.length).toBe(1);
      expect(VALIDATIONS[0]).toMatchObject({label_id: 11, validation_result: 'Agree', source: 'AccessScorePanel'});
      // A tile opens the shared label card.
      await tile.locator('.lmc__open').click();
      await expect(page.locator('#label-modal')).toBeVisible();
      await page.keyboard.press('Escape');
      // A reweighting keeps the panel up and re-reads its numbers.
      await page.locator('#acs-weights-toggle').click();
      await page.locator('#acs-weight-CurbRamp').fill('0');
      await page.locator('#acs-weight-CurbRamp').dispatchEvent('input');
      await page.locator('#acs-weight-CurbRamp').dispatchEvent('change');
      await expect(panel).toBeVisible();
      await expect(panel.locator('.acs-panel__score')).toHaveText('50.0/ 100');
      await expect(tile.locator('.acs-tile__effect')).toHaveText('+0.00');
      // A press pins the "i"'s card, and Escape takes the card down, not the panel (#6230).
      await scoreInfo.click();
      await expect(page.locator('#ps-tooltip')).toHaveClass(/ps-tooltip--pinned/);
      await expect(scoreInfo).toHaveAttribute('aria-expanded', 'true');
      await page.keyboard.press('Escape');
      await expect(page.locator('#ps-tooltip')).not.toHaveClass(/ps-tooltip--visible/);
      await expect(panel).toBeVisible();
      // Escape in the panel deselects.
      await panel.locator('#acs-panel-title').focus();
      await page.keyboard.press('Escape');
      await expect(panel).toBeHidden();
      await expect.poll(() => urlParam(page, 'sel')).toBeNull();
    });

  test('a cluster dot opens a sheet sized to its cards, beaconed and tail-tied to the dot as LabelMap does (#5748)',
    async ({page, consoleErrors}) => {
      await page.goto('/accessScore?sel=1');
      await waitForAppReady(page);
      await waitForTool(page);
      // The stubbed style draws no hit-testable dot, so open the cluster through the page's own entry point, with
      // the dot's position as a click would carry it.
      await page.evaluate(() => window.accessScore.selectCluster({
        label_cluster_id: 1, label_type: 'CurbRamp', street_edge_id: 1, intersection_id: null, region_id: 1,
        median_severity: 1, cluster_size: 1, label_ids: [11], coordinates: [-74.009, 40.8805],
      }));
      const sheet = page.locator('.acs-sheet');
      await expect(sheet).toBeVisible();
      await expect(sheet.locator('.acs-sheet__title')).toContainText('Curb Ramp');
      await expect(sheet.locator('.lmc')).toHaveCount(1);
      // One card: the sheet is a card and a title wide, not the width of the window.
      const box = await sheet.boundingBox();
      expect(box.width).toBeLessThan(620);
      // The dot is beaconed and the sheet tail-tied to it; the camera parked the dot clear of the sheet.
      await expect(page.locator('.labelmap-beacon--spotlight')).toHaveCount(1);
      await expect(page.locator('.labelmap-tail')).toBeVisible();
      await expect.poll(() => page.evaluate(() => window.accessScore.map.getZoom())).toBeGreaterThanOrEqual(16);
      // The arrows tour the clusters on the map: next is the nearest not yet visited, the obstacle cluster on
      // street 2; prev retraces.
      const nextArrow = sheet.locator('.acs-sheet__paging--next');
      await expect(nextArrow).toBeEnabled();
      await expect(sheet.locator('.acs-sheet__paging--prev')).toBeDisabled();
      await page.keyboard.press('ArrowRight');
      await expect(sheet.locator('.acs-sheet__title')).toContainText('Obstacle');
      await expect(sheet.locator('.lmc')).toHaveCount(2);
      await expect(nextArrow).toBeDisabled();
      await sheet.locator('.acs-sheet__paging--prev').click();
      await expect(sheet.locator('.acs-sheet__title')).toContainText('Curb Ramp');
      // Closing leaves one flash on the dot and takes the tail away.
      await page.keyboard.press('Escape');
      await expect(sheet).toBeHidden();
      await expect(page.locator('.labelmap-beacon--flash')).toHaveCount(1);
      await expect(page.locator('.labelmap-tail')).toBeHidden();
      expect(consoleErrors).toEqual([]);
    });

  test('a scored crossing\'s dot opens the crossing card, lights its clusters, and flies the map when pressed (#5748)',
    async ({page, context, consoleErrors}) => {
      // Street 1 gains a crossing at its start, intersection 7, with one Good ramp cluster at the corner.
      await context.route('**/v3/api/accessScoreStreets*', (route) => {
        const streets = streetsFixture();
        streets.features[0].properties.start_intersection_id = 7;
        return route.fulfill({json: streets});
      });
      const zero = {'1': 0, '2': 0, '3': 0, 'null': 0};
      await context.route('**/v3/api/accessScoreIntersections*', (route) => route.fulfill({json: {
        type: 'FeatureCollection',
        features: [{
          type: 'Feature', geometry: {type: 'Point', coordinates: [-74.009, 40.88]},
          properties: {
            intersection_id: 7, region_id: 1, degree: 4, grade_separated: false, street_edge_ids: [1], audit_count: 1,
            severity_counts: {
              CurbRamp: {'1': 1, '2': 0, '3': 0, 'null': 0}, NoCurbRamp: zero, Crosswalk: zero, Signal: zero,
            },
            tag_adjustments: {CurbRamp: 0, NoCurbRamp: 0, Crosswalk: 0, Signal: 0},
            cluster_counts: {CurbRamp: 1},
          },
        }],
      }}));
      await context.route('**/v3/api/labelClusters*', (route) => {
        const clusters = clustersFixture();
        clusters.features.push({
          type: 'Feature', geometry: {type: 'Point', coordinates: [-74.009, 40.88]},
          properties: {
            label_cluster_id: 3, label_type: 'CurbRamp', street_edge_id: 1, intersection_id: 7, region_id: 1,
            region_name: 'Fixture', median_severity: 1, cluster_size: 1, label_ids: [11],
            agree_count: 0, disagree_count: 0, unsure_count: 0,
          },
        });
        return route.fulfill({json: clusters});
      });
      await page.goto('/accessScore?sel=1');
      await waitForAppReady(page);
      await waitForTool(page);
      const panel = page.locator('#acs-panel');
      await expect(panel).toBeVisible();
      // The hop is in the header now, beside the title.
      await expect(panel.locator('.acs-panel__head [data-acs-hop="ExploreHere"]')).toBeVisible();
      const start = panel.locator('button.acs-panel__end--start');
      await expect(start).toContainText('Start crossing');
      await expect(panel.locator('button.acs-panel__end--end')).toHaveCount(0);
      await expect(panel.locator('[data-acs-group="start"] .acs-tile')).toHaveCount(1);

      const card = panel.locator('#acs-crossing-card');
      await expect(card).toBeHidden();
      await start.hover();
      await expect(card).toBeVisible();
      await expect(card).toHaveAttribute('role', 'tooltip');
      // The inset is a real map, built once; with no tile archive it draws blank, which is fine.
      await expect(card.locator('.acs-crossing-card__map .maplibregl-canvas')).toHaveCount(1);
      await expect(card.locator('.acs-crossing-card__row .acs-crossing-card__type')).toHaveText('Curb Ramp');
      await expect(card.locator('.acs-crossing-card__row .acs-row__effect')).toHaveText('+0.75');
      await expect(card.locator('.acs-crossing-card__crop')).toHaveCount(1);
      await expect(card.locator('.acs-crossing-card__crop img.acs-crossing-card__image')).toBeVisible();
      // Nothing to press in a tooltip.
      await expect(card.locator('button, a')).toHaveCount(0);
      // The crossing's group is the lit one; the block's tile dims.
      await expect(panel.locator('[data-acs-group="start"]')).toHaveClass(/is-on/);
      await expect(panel.locator('[data-acs-group="block"] .acs-tile')).toHaveClass(/is-dim/);
      // Leaving closes the card and lifts the lights.
      await panel.locator('#acs-panel-title').hover();
      await expect(card).toBeHidden();
      await expect(panel.locator('[data-acs-group="block"] .acs-tile')).not.toHaveClass(/is-dim/);

      // By keyboard: focus opens the same card; Escape closes it and leaves the panel up.
      await start.focus();
      await expect(card).toBeVisible();
      await expect(card.locator('.acs-crossing-card__map .maplibregl-canvas')).toHaveCount(1);
      await page.keyboard.press('Escape');
      await expect(card).toBeHidden();
      await expect(panel).toBeVisible();

      // A press flies the map to the crossing, closer than the street zoom.
      const zoomBefore = await page.evaluate(() => window.accessScore.map.getZoom());
      await start.click();
      await expect.poll(() => page.evaluate(() => window.accessScore.map.getZoom())).toBeGreaterThan(zoomBefore);
      await expect.poll(() => page.evaluate(() => window.accessScore.map.getZoom())).toBeCloseTo(18, 0);
      expect(consoleErrors).toEqual([]);
    });

  test('coloring by slope swaps the paint and the legend, reaches the URL, and the street panel draws the profile (#5223)',
    async ({page, context, consoleErrors}) => {
      // The slope controls only exist in a sampled city, so the live config gains a gradient block, streets 1 and 3
      // gain slope fields (3 is unaudited: slope needs no labels), and the per-street profile is stubbed.
      await context.route('**/v3/api/accessScoreConfig', async (route) => {
        const config = await (await route.fetch()).json();
        config.grade = {
          walking_surface_limit: 0.05, ramp_limit: 1 / 12, map_class_breaks: [1 / 48, 0.05, 1 / 12, 0.125],
          region_steep_share_class_breaks: [0.05, 0.15, 0.3, 0.5], region_min_grade_coverage: 0.5,
          sources: [{dem_source: 'fixture-dem', title: 'Fixture DEM', credit: 'Elevation: Fixture Survey',
            licence: 'Public domain', url: 'https://example.org/dem', street_count: 2}],
        };
        return route.fulfill({json: config});
      });
      const slope = (mean, max) => ({
        mean_grade: mean, max_grade: max, net_grade: -mean, total_climb_meters: 0.5, total_descent_meters: 6.5,
        meters_over_5pct: 40, meters_over_8pct: 0, grade_confidence: 'high', grade_quality: 'measured',
        dem_source: 'fixture-dem',
      });
      await context.route('**/v3/api/accessScoreStreets*', (route) => {
        const streets = streetsFixture();
        Object.assign(streets.features[0].properties, slope(0.062, 0.081));
        Object.assign(streets.features[2].properties, slope(0.01, 0.015));
        return route.fulfill({json: streets});
      });
      await context.route('**/v3/api/streetGrade*', (route) => route.fulfill({json: {
        street_edge_id: 1, max_grade: 0.081, max_grade_from_meters: 50, max_grade_to_meters: 100,
        profile: {spacing_meters: 50, elevations_meters: [104, 101.5, 98]},
      }}));

      await page.goto('/accessScore');
      await waitForAppReady(page);
      await waitForTool(page);
      const lineColor = () => page.evaluate(() => window.accessScore.map.getPaintProperty('acs-streets', 'line-color'));
      expect(JSON.stringify(await lineColor())).toContain('interpolate');
      await expect(page.locator('.ps-map-legend__grade')).toBeHidden();

      await page.locator('#acs-show-grade').check();
      expect(JSON.stringify(await lineColor())).toContain('step');
      await expect(page.locator('.ps-map-legend__grade')).toBeVisible();
      await expect(page.locator('.ps-map-legend__class')).toHaveCount(6);
      await expect(page.locator('.ps-map-legend__score')).toBeHidden();
      // The classes are a named list, not an image: a screen reader reaches each row's grades.
      const classes = page.getByRole('group', {name: 'Street grade'}).getByRole('listitem');
      await expect(classes).toHaveCount(6);
      // Steepest first: the class a reader is looking for leads.
      await expect(classes.first()).toHaveText(/Over 12\.5%/);
      await expect(classes.nth(4)).toHaveText(/Under 2\.1%/);
      // Slope is drawn for every street, so the toggle that would decide nothing is off until the score returns.
      await expect(page.locator('#acs-show-unaudited')).toBeDisabled();
      await expect.poll(() => urlParam(page, 'grade')).toBe('1');
      // The credit rides on the street source, so the map's own attribution control carries it.
      await expect(page.locator('.maplibregl-ctrl-attrib')).toContainText('Elevation: Fixture Survey');

      // The choice holds in Neighborhoods, under classes of its own: shares of street length, not grades.
      await page.locator('label[for="acs-unit-regions"]').click();
      await expect(page.locator('#acs-grade-option')).toBeVisible();
      await expect(page.locator('.ps-map-legend__title')).toHaveText('Street length steeper than 5%');
      await page.locator('label[for="acs-unit-streets"]').click();
      await expect(page.locator('.ps-map-legend__title')).toHaveText('Street grade · Steepest stretch');

      // A shared link opens on the slope coloring with the street's card up, profile and credit included.
      await page.goto('/accessScore?grade=1&sel=1');
      await waitForAppReady(page);
      await waitForTool(page);
      await expect(page.locator('#acs-show-grade')).toBeChecked();
      await expect(page.locator('.ps-map-legend__grade')).toBeVisible();
      const panel = page.locator('#acs-panel');
      await expect(panel).toContainText('Steepest 8.1% · average 6.2%');
      // The profile takes the block's place between the crossings, the block's figures in a pill beneath it.
      await expect(panel.locator('.acs-panel__components--profile svg.elevation-profile__chart')).toBeVisible();
      await expect(panel.locator('.acs-panel__components--profile .acs-panel__block')).toContainText('Block');
      // The bracket marks the stretch the backend placed; the legend's rows are toggles that highlight the chart.
      await expect(panel.locator('.elevation-profile__callout')).toContainText('8.1%');
      const rows = panel.locator('.elevation-profile__legend').getByRole('button');
      await expect(rows).toHaveCount(2);
      // By keyboard: a legend row is a real button, reachable and pressable without a pointer.
      await rows.first().press('Enter');
      await expect(rows.first()).toHaveAttribute('aria-pressed', 'true');
      await expect(panel.locator('.elevation-profile')).toHaveClass(/elevation-profile--filtered/);
      await expect(panel.locator('.acs-panel__credits .acs-panel__credit').first()).toHaveText('Elevation: Fixture Survey');

      await page.locator('#acs-show-grade').uncheck();
      await expect(page.locator('#acs-show-unaudited')).toBeEnabled();
      expect(JSON.stringify(await lineColor())).toContain('interpolate');
      await expect.poll(() => urlParam(page, 'grade')).toBeNull();
      expect(consoleErrors).toEqual([]);
    });

  test('the Slope section weighs slope into the score, makes a steep street a barrier, and rides in the URL (#5223)',
    async ({page, context, consoleErrors}) => {
      await stubGradient(context);
      await page.goto('/accessScore');
      await waitForAppReady(page);
      await waitForTool(page);

      // Folded, at the engine's own settings, and with nothing to reset. Street 1 already carries the whole weight
      // before anything is touched.
      await expect(page.locator('#acs-slope-section')).toBeVisible();
      await expect(page.locator('#acs-slope')).toBeHidden();
      await page.locator('#acs-slope-toggle').click();
      await expect(page.locator('#acs-slope-weight')).toHaveValue('1');
      await expect(page.locator('#acs-slope-weight-value')).toHaveText('×1.00');
      await expect(page.locator('#acs-slope-statistic')).toHaveValue('max_grade');
      await expect(page.locator('#acs-slope-reset')).toBeHidden();
      await expect(page.locator('#acs-slope-impact')).toHaveText('Affects 1 of 2 scored streets · 1 at the full penalty');
      const weighed = await scoreOf(page, 1);
      // Street 2 has no slope at all, so it is scored from its labels whatever the settings say.
      expect(await scoreOf(page, 2)).toBeCloseTo(0.119, 2);

      // A weight of 0 is how slope leaves the score, and the control says "Off" rather than "×0.00".
      await page.locator('#acs-slope-weight').fill('0');
      await expect(page.locator('#acs-slope-weight-value')).toHaveText('Off');
      await expect(page.locator('#acs-slope-weight-row')).toHaveClass(/ps-weight--off/);
      const flat = await scoreOf(page, 1);
      expect(flat).toBeCloseTo(0.818, 2);
      expect(weighed).toBeCloseTo(1 / (1 + Math.exp(-(Math.log(flat / (1 - flat)) - 1))), 6);
      await expect(page.locator('#acs-slope-summary')).not.toBeEmpty();
      await expect.poll(() => urlParam(page, 'gs')).toBe('w:0');
      // The counts describe what the settings reach, the same street whether or not it costs anything.
      await expect(page.locator('#acs-slope-impact')).toHaveText('Affects 1 of 2 scored streets · 1 at the full penalty');
      // And a settled change says how many streets it moved, since the map repaints with no motion of its own.
      await expect(page.locator('#acs-slope-flash')).toHaveText('Updated · 1 street changed');
      await page.locator('#acs-slope-weight').fill('1');

      // The over-limit measure uses fixed limits, so the thresholds switch off and say why.
      await page.locator('#acs-slope-statistic').selectOption('meters_over_limit');
      await expect(page.locator('#acs-slope-low')).toBeDisabled();
      await expect(page.getByRole('status').filter({hasText: 'accessibility limits of 5% and 8.3%'})).toBeVisible();
      await page.locator('#acs-slope-statistic').selectOption('max_grade');

      // The rows that explain the score have one for what slope took off it.
      await page.goto('/accessScore?sel=1');
      await waitForAppReady(page);
      await waitForTool(page);
      await expect(page.locator('.acs-row[data-type="grade"] .acs-row__effect')).toHaveText('−1.00');

      // A barrier at the default 12.5% leaves a street whose steepest stretch is 12% alone; at 10% it scores 0.
      await page.locator('#acs-slope-toggle').click();
      await page.locator('#acs-slope-barrier').check();
      await expect.poll(() => urlParam(page, 'gs')).toBe('b:0.125');
      expect(await scoreOf(page, 1)).toBeGreaterThan(0);
      await page.locator('#acs-slope-barrier-threshold').fill('10');
      await page.locator('#acs-slope-barrier-threshold').blur();
      await expect.poll(() => scoreOf(page, 1)).toBe(0);
      await expect.poll(() => urlParam(page, 'gs')).toBe('b:0.1');
      await expect(page.locator('#acs-slope-impact')).toContainText('1 scored 0');

      // The link restores the settings, opens the fold, and the street panel says what slope did.
      await page.goto('/accessScore?gs=b:0.1&sel=1');
      await waitForAppReady(page);
      await waitForTool(page);
      await expect(page.locator('#acs-slope')).toBeVisible();
      await expect(page.locator('#acs-slope-barrier')).toBeChecked();
      await expect(page.locator('.acs-panel__block')).toContainText('barrier: 0');
      await expect(page.locator('[data-acs-grade-line] .acs-info'))
        .toHaveAttribute('data-ps-tooltip', 'The segment scores 0: steeper than the 10% barrier.');
      await expect(page.locator('[data-acs-grade-line] .acs-info')).toHaveAttribute('aria-label', 'More information');
      await expect(page.locator('.acs-row[data-type="grade"] .acs-row__effect')).toHaveText('barrier: 0');

      await page.locator('#acs-slope-reset').click();
      await expect.poll(() => scoreOf(page, 1)).toBeCloseTo(weighed, 9);
      await expect.poll(() => urlParam(page, 'gs')).toBeNull();
      expect(consoleErrors).toEqual([]);
    });

  test('the map legend\'s slope classes brush the map, with ctrl-click for more, and ride in the URL (#5223)',
    async ({page, context, consoleErrors}) => {
      await stubGradient(context);
      await page.goto('/accessScore');
      await waitForAppReady(page);
      await waitForTool(page);

      // The classes only stand in for the score ramp while the streets are colored by slope.
      const classes = page.locator('.ps-map-legend__class');
      await expect(page.locator('.ps-map-legend__grade')).toBeHidden();
      await page.locator('#acs-show-grade').check();
      await expect(page.locator('.ps-map-legend__grade')).toBeVisible();
      // Five classes from four breaks, steepest first, plus the row for a street with no slope at all.
      await expect(classes).toHaveCount(6);
      await expect(classes.first()).toContainText('Over 12.5%');
      // Rows are found by the class they stand for (gentlest = 0, as `gc` names them), not where they are listed.
      const byClass = (k) => page.locator(`.ps-map-legend__class[data-class="${k}"]`);
      // The title names the statistic the score is on, so the colors cannot claim a grade the score is not using.
      await expect(page.locator('.ps-map-legend__title')).toHaveText('Street grade · Steepest stretch');

      // Street 1's steepest stretch is 12%, in the 8.3%–12.5% class; clicking it brushes the map on that class.
      const steep = byClass(3);
      await steep.click();
      await expect(steep).toHaveAttribute('aria-pressed', 'true');
      await expect(byClass(0)).toHaveClass(/ps-map-legend__class--out/);
      await expect(page.locator('#acs-dock-brush')).toBeVisible();
      await expect(page.locator('#acs-dock-brush-text')).toContainText('8.3% – 12.5%');
      await expect(page.locator('#acs-dock-brush-text')).toContainText('1 street');
      await expect.poll(() => urlParam(page, 'gc')).toBe('3');

      // Ctrl-click adds the no-slope class without dropping the first.
      await byClass(-1).click({modifiers: ['Control']});
      await expect(byClass(-1)).toHaveAttribute('aria-pressed', 'true');
      await expect(steep).toHaveAttribute('aria-pressed', 'true');
      await expect.poll(() => urlParam(page, 'gc')).toBe('n,3');
      await expect(page.locator('#acs-dock-brush-text')).toContainText('3 streets');

      // The dock's own Clear lifts it, and the legend's rows follow.
      await page.locator('#acs-dock-brush-clear').click();
      await expect(steep).toHaveAttribute('aria-pressed', 'false');
      await expect.poll(() => urlParam(page, 'gc')).toBeNull();

      // A shared link restores the selection; brushing a score range then takes the brush over.
      await page.goto('/accessScore?grade=1&gc=3');
      await waitForAppReady(page);
      await waitForTool(page);
      await expect(byClass(3)).toHaveAttribute('aria-pressed', 'true');
      await page.locator('.acs-histogram__bin').nth(8).click();
      await expect(byClass(3)).toHaveAttribute('aria-pressed', 'false');
      await expect.poll(() => urlParam(page, 'gc')).toBeNull();
      await expect.poll(() => urlParam(page, 'b')).toBe('80-90');
      expect(consoleErrors).toEqual([]);
    });

  test('a ranked row shows its neighborhood\'s card to the keyboard, and lists the unscored ones last (#6152)',
    async ({page, context, consoleErrors}) => {
      await stubRegionGrades(context);
      await page.goto('/accessScore?unit=regions');
      await waitForAppReady(page);
      await waitForTool(page);
      const rows = page.locator('.acs-rank__row');
      await expect(rows).toHaveCount(3);
      // The barely explored neighborhood is still reachable: last, with no position and no score.
      const third = rows.nth(2);
      await expect(third).toHaveAttribute('data-row-id', '3');
      await expect(third.locator('.acs-rank__score')).toHaveText('—');
      await expect(page.locator('.acs-rank__note')).toHaveText('1 not scored yet (under 80% explored)');

      // From the keyboard, a row shows the card the map shows on hover, and Escape puts it away.
      const card = page.locator('.acs-tooltip .acs-card');
      await page.locator('[data-acs-city-report="rank-city-report"]').focus();
      await page.keyboard.press('Tab');
      await expect(rows.first()).toBeFocused();
      await expect(card).toBeVisible();
      await expect(card.locator('.acs-card__rank')).toHaveText('Rank 1 of 2');
      await expect(card.locator('.acs-strip')).toHaveAttribute('role', 'img');
      await page.keyboard.press('Escape');
      await expect(card).toHaveCount(0);
      await expect(rows.first()).toBeFocused();
      await page.keyboard.press('Tab');
      await page.keyboard.press('Tab');
      await expect(third).toBeFocused();
      await expect(card.locator('.acs-card__state')).toHaveText('Not scored yet');
      await expect(card).toContainText('Scored at80%');

      // A click opens the neighborhood; the card does not stay over it.
      await rows.first().click();
      await expect(page.locator('#acs-panel')).toBeVisible();
      await expect(card).toHaveCount(0);
      expect(consoleErrors).toEqual([]);
    });

  test('coloring neighborhoods by grade paints the steep share, hatches the unmeasured, and rides in the URL (#6151)',
    async ({page, context, consoleErrors}) => {
      await stubRegionGrades(context);
      await page.goto('/accessScore?unit=regions');
      await waitForAppReady(page);
      await waitForTool(page);
      // On the score, the hatch is the barely explored neighborhood.
      await expect.poll(async () => (await regionPaint(page)).hatched).toEqual([3]);
      expect((await regionPaint(page)).fill).toContain('interpolate');
      await expect(page.locator('.ps-map-legend__grade')).toBeHidden();

      await page.locator('#acs-show-grade').check();
      const byGrade = await regionPaint(page);
      expect(byGrade.fill).toContain('step');
      expect(byGrade.fill).toContain('grade_share');
      // By grade it is the unmeasured one, and the barely explored one wears its color.
      expect(byGrade.hatched).toEqual([2]);
      await expect(page.locator('.ps-map-legend__title')).toHaveText('Street length steeper than 5%');
      const rows = page.getByRole('group', {name: 'Street length steeper than 5%'}).getByRole('listitem');
      await expect(rows).toHaveText(['Over 50%', '30% – 50%', '15% – 30%', '5% – 15%', 'Under 5%',
        'Not enough grade data']);
      await expect(page.locator('.ps-map-legend__grade button')).toHaveCount(0);
      await expect.poll(() => urlParam(page, 'grade')).toBe('1');

      // Streets take their own classes under the same box, and hand the choice back.
      await page.locator('label[for="acs-unit-streets"]').click();
      await expect(page.locator('#acs-show-grade')).toBeChecked();
      await expect(page.locator('.ps-map-legend__grade button')).toHaveCount(6);
      await page.locator('label[for="acs-unit-regions"]').click();
      await expect(page.locator('#acs-show-grade')).toBeChecked();
      expect((await regionPaint(page)).fill).toContain('grade_share');

      // Hover: the share, and the legend's row for it. The explored-too-little neighborhood has its grade all the same.
      const tooltip = page.locator('.acs-tooltip');
      const marked = page.locator('.ps-map-legend__class--here');
      await hoverRegion(page, 1);
      await expect(tooltip).toContainText('23.3% of street length steeper than 5%');
      await expect(marked).toHaveText(['15% – 30%']);
      await hoverRegion(page, 3);
      await expect(tooltip.locator('.acs-card__state')).toHaveText('Not scored yet');
      await expect(tooltip.locator('.acs-card__pairs')).toContainText('Explored10%');
      await expect(tooltip).toContainText('60% of street length steeper than 5%');
      await expect(marked).toHaveText(['Over 50%']);
      await hoverRegion(page, 2);
      await expect(tooltip).toContainText('Not enough grade data (0% of street length measured)');
      await expect(marked).toHaveText(['Not enough grade data']);

      // A shared link opens on it, with the panel's grade facts and the elevation credit up.
      await page.goto('/accessScore?unit=regions&grade=1&sel=1');
      await waitForAppReady(page);
      await waitForTool(page);
      expect((await regionPaint(page)).fill).toContain('grade_share');
      const panel = page.locator('#acs-panel');
      await expect(panel).toContainText('Steeper than 5%: 23.3% of street length');
      await expect(panel).toContainText('Steeper than 8.3%: 5% of street length');
      await expect(panel).toContainText('Steepest street: 12%');
      // Measured in full, so there is nothing to say about coverage.
      await expect(panel).not.toContainText('Grade measured on');
      await expect(marked).toHaveText(['15% – 30%']);
      await expect(page.locator('.maplibregl-ctrl-attrib')).toContainText('Elevation: Fixture Survey');
      // The panel of a neighborhood explored too little to score has its grade facts all the same.
      await page.goto('/accessScore?unit=regions&grade=1&sel=3');
      await waitForAppReady(page);
      await waitForTool(page);
      await expect(panel.locator('.acs-card__state')).toHaveText('Not scored yet');
      await expect(panel).toContainText('Steeper than 5%: 60% of street length');
      await page.reload();
      await waitForAppReady(page);
      await waitForTool(page);
      expect([await urlParam(page, 'unit'), await urlParam(page, 'grade')]).toEqual(['regions', '1']);
      await expect(page.locator('#acs-show-grade')).toBeChecked();

      await page.locator('#acs-show-grade').uncheck();
      const byScore = await regionPaint(page);
      expect(byScore.fill).toContain('interpolate');
      expect(byScore.hatched).toEqual([3]);
      await expect.poll(() => urlParam(page, 'grade')).toBeNull();
      expect(consoleErrors).toEqual([]);
    });

  for (const {city, options} of [
    {city: 'a city on a coarse elevation model', options: {coarse: true}},
    {city: 'a config without the neighborhood classes', options: {regionFields: false}},
  ]) {
    test(`${city} keeps its neighborhoods on the score, by link and by unit switch (#6151)`,
      async ({page, context, consoleErrors}) => {
        await stubRegionGrades(context, options);
        const onScore = async () => {
          await expect(page.locator('#acs-grade-option')).toBeHidden();
          await expect(page.locator('.ps-map-legend__score')).toBeVisible();
          await expect(page.locator('.ps-map-legend__grade')).toBeHidden();
          // The hatch is the completion floor's, never the whole city for want of a measured neighborhood.
          await expect.poll(async () => (await regionPaint(page)).hatched).toEqual([3]);
          expect((await regionPaint(page)).fill).toContain('interpolate');
        };
        await page.goto('/accessScore?unit=regions&grade=1');
        await waitForAppReady(page);
        await waitForTool(page);
        await onScore();

        // Its streets still have grades to color by, so the option is there for them.
        await page.locator('label[for="acs-unit-streets"]').click();
        await expect(page.locator('#acs-show-grade')).toBeChecked();
        await expect(page.locator('.ps-map-legend__grade')).toBeVisible();
        await page.locator('label[for="acs-unit-regions"]').click();
        await onScore();
        expect(consoleErrors).toEqual([]);
      });
  }

  test('what\'s here counts the whole city, and the photo strip shows the worst clusters of the scope', async ({page}) => {
    await page.goto('/accessScore');
    await waitForAppReady(page);
    await waitForTool(page);
    // The needle names the city the backend serves and calls the number what it is: the city's average.
    await expect(page.locator('.acs-histogram__needle-label')).toHaveText(/\S.* average: \d+$/);
    // Citywide: two curb ramps (good) and two obstacles (severe) from the fixture streets.
    await expect(page.locator('.acs-whats-here__caption')).toHaveText('citywide');
    await expect(page.locator('.acs-whats-here__row[data-type="CurbRamp"] .acs-whats-here__count')).toHaveText('2');
    await expect(page.locator('.acs-whats-here__row[data-type="Obstacle"] .acs-whats-here__count')).toHaveText('2');
    await expect(page.locator('.acs-whats-here__row[data-type="Obstacle"] .acs-whats-here__segment[data-bucket="3"]'))
      .toBeVisible();
    // "(lowest scoring)" is a comparison, so the fixture's one neighborhood is captioned by its name alone (#5419).
    await expect(page.locator('.acs-photos__caption')).toHaveText('Photos from Fixture');
    const items = page.locator('.acs-photos__item');
    await expect(items).toHaveCount(2);
    // Worst first: the severity-3 obstacle cluster, shown by its newest label, ahead of the good curb ramps; no
    // crops locally → placeholders.
    await expect(items.nth(0)).toHaveAttribute('data-label-id', '13');
    await expect(items.nth(0).locator('.lmc__placeholder')).toBeVisible();
    await expect(items.nth(0).locator('.lmc__open')).toHaveAttribute('data-ps-tooltip', /Obstacle in Path, High/);
    // With no picture there is nothing to judge, so its chips are locked.
    await expect(items.nth(0).locator('.lmc__vote--agree')).toBeDisabled();
    // A street selection narrows the strip to that street's clusters.
    await page.evaluate(() => window.accessScore.dock.setSelection({unit: 'streets', id: 1}));
    await expect(page.locator('.acs-photos__caption')).toHaveText('Photos from Cedar Lane · Street 1');
    await expect(items).toHaveCount(1);
    await expect(items.nth(0)).toHaveAttribute('data-label-id', '11');
    await expect(page.locator('.acs-whats-here__caption')).toHaveText('on Cedar Lane');
    // A vote from the thumbnail's chips lands as a static-crop validation and shows at once.
    const agree = items.nth(0).locator('.lmc__vote--agree');
    await expect(agree.locator('.lmc__vote-count')).toHaveText('2');
    await agree.click();
    await expect(agree).toHaveAttribute('aria-pressed', 'true');
    await expect(agree.locator('.lmc__vote-count')).toHaveText('3');
    await expect.poll(() => VALIDATIONS.length).toBe(1);
    expect(VALIDATIONS[0]).toMatchObject({
      label_id: 11, validation_result: 'Agree', viewer_type: 'StaticCrop', source: 'AccessScoreStrip', undone: false,
      canvas_width: 720, canvas_height: 480, canvas_x: 300, canvas_y: 200,
    });
    // The same chip again clears the vote.
    await agree.click();
    await expect(agree).toHaveAttribute('aria-pressed', 'false');
    await expect.poll(() => VALIDATIONS.length).toBe(2);
    expect(VALIDATIONS[1]).toMatchObject({validation_result: 'Agree', undone: true});
    // A thumbnail opens the shared label card.
    await items.nth(0).locator('.lmc__open').click();
    await expect(page.locator('#label-modal')).toBeVisible();
  });

  test('reset everything returns the weights, the selection, the brush and the URL to the opening state', async ({page, context}) => {
    // A city with slopes, so the grade weight is there to turn off.
    await stubGradient(context);
    await page.goto('/accessScore');
    await waitForAppReady(page);
    await waitForTool(page);
    const openingScore = await scoreOf(page, 1);
    const openingLinks = [['/reports', 'City Report'], ['/reports', 'Compare in the City Report']];
    expect(await cityReportLinks(page)).toEqual(openingLinks);
    await page.locator('#acs-slope-toggle').click();
    await page.locator('#acs-slope-weight').fill('0');
    await page.locator('#acs-slope-weight').dispatchEvent('change');
    await expect.poll(() => cityReportLinks(page)).toEqual(openingLinks.map(([, name]) => ['/reports?gs=w%3A0', name]));
    await page.locator('#acs-weights-toggle').click();
    await page.locator('#acs-weight-CurbRamp').fill('0');
    await page.locator('#acs-weight-CurbRamp').dispatchEvent('input');
    await page.locator('#acs-weight-CurbRamp').dispatchEvent('change');
    await page.evaluate(() => window.accessScore.dock.setSelection({unit: 'streets', id: 1}));
    await page.evaluate(() => window.accessScore.mapView.setSelection({unit: 'streets', id: 1}));
    await page.locator('.acs-histogram__bin').nth(1).click();
    await selectPlace(page);
    await expect(page.locator('.ps-search-pin')).toHaveCount(1);
    await expect.poll(() => urlParam(page, 'w')).toContain('CurbRamp:0');
    await expect.poll(() => urlParam(page, 'b')).toBe('10-20');
    const standard = ['/reports?gs=w%3A0', 'City Report · standard weights'];
    expect(await cityReportLinks(page)).toEqual([standard, standard]);
    await page.locator('#acs-reset-all').click();
    expect(await scoreOf(page, 1)).toBeCloseTo(openingScore, 6);
    // This handler has a path of its own, so the City Report links are told separately (#6046).
    expect(await cityReportLinks(page)).toEqual(openingLinks);
    await expect(page.locator('#acs-reset')).toBeHidden();
    await expect(page.locator('#acs-panel')).toBeHidden();
    await expect(page.locator('#acs-dock-brush')).toBeHidden();
    // The searched place is part of "everything" (#5321).
    await expect(page.locator('.ps-search-pin')).toHaveCount(0);
    await expect(page.locator('#labelmap-search-box input[role="combobox"]')).toHaveValue('');
    for (const name of ['w', 'gs', 'sel', 'b', 'unit', 'dock']) {
      await expect.poll(() => urlParam(page, name)).toBeNull();
    }
  });

  test('with nothing selected, the photo strip follows the area in view once zoomed in', async ({page}) => {
    await page.goto('/accessScore');
    await waitForAppReady(page);
    await waitForTool(page);
    await expect(page.locator('.acs-photos__caption')).toHaveText('Photos from Fixture');
    // A reader's own move (eventData stands in for the pointer event) over the fixture region, zoomed to street level.
    await page.evaluate(() => window.accessScore.map.jumpTo(
      {center: [-74.009, 40.8805], zoom: 15}, {originalEvent: {type: 'test'}}));
    await expect(page.locator('.acs-photos__caption')).toHaveText('Photos from the area in view');
    // Both fixture clusters sit inside this view; worst first, as everywhere.
    const items = page.locator('.acs-photos__item');
    await expect(items).toHaveCount(2);
    await expect(items.nth(0)).toHaveAttribute('data-label-id', '13');
    // A selection outranks the view.
    await page.evaluate(() => window.accessScore.dock.setSelection({unit: 'streets', id: 2}));
    await expect(page.locator('.acs-photos__caption')).toHaveText('Photos from Teaneck Road · Street 2');
    await expect(items).toHaveCount(1);
  });

  test('the dark basemap comes from the URL, and the toggle swaps it live without leaving the page', async ({page}) => {
    await page.goto('/accessScore?dark=1');
    await waitForAppReady(page);
    await waitForTool(page);
    await expect(page.locator('#acs-map-holder')).toHaveClass(/acs-map-holder--dark/);
    await expect(page.locator('#acs-dark-map')).toBeChecked();
    // The map wears the dark stepping (pale jade at the top) while the band keeps the light ramp's deep jade.
    // Mid-swap the layer is gone (setStyle drops it, remount brings it back), so a missing layer reads as ''.
    const streetTopStop = () => page.evaluate(() => {
      const map = window.accessScore.map;
      if (!map.getLayer('acs-streets')) return '';
      return JSON.stringify(map.getPaintProperty('acs-streets', 'line-color')).toUpperCase();
    });
    expect(await streetTopStop()).toContain('#A5E0C0');
    expect(await page.locator('#acs-dock-strip .acs-dock__strip-bar').evaluate((el) => el.style.background))
      .toMatch(/rgb\(57, 94, 73\)|#395E49/i);

    // Toggling off is a live style swap: the page object survives and the layers come back on the light ramp.
    await page.evaluate(() => { window.__acsMarker = 1; });
    await page.locator('#acs-dark-map').uncheck();
    await expect(page.locator('#acs-map-holder')).not.toHaveClass(/acs-map-holder--dark/);
    await expect.poll(streetTopStop).toContain('#395E49');
    expect(await page.evaluate(() => window.__acsMarker)).toBe(1);
    await expect.poll(() => urlParam(page, 'dark')).toBeNull();
    // Scores are written again after the remount: street 1 keeps its color state.
    await expect.poll(() => scoreOf(page, 1)).toBeCloseTo(0.8176, 3);
  });

  test('the dock state round-trips through the URL', async ({page}) => {
    await page.goto('/accessScore?dock=0&b=80-90');
    await waitForAppReady(page);
    await waitForTool(page);
    await expect(page.locator('#acs-dock')).toHaveClass(/acs-dock--collapsed/);
    await expect(page.locator('#acs-dock-toggle')).toHaveAttribute('aria-expanded', 'false');
    expect(await page.evaluate(() => window.accessScore.dock.state))
      .toEqual({open: false, brush: {kind: 'score', from: 8, to: 9}, focus: null});

    await page.locator('#acs-dock-toggle').click();
    await expect(page.locator('#acs-dock-body')).toBeVisible();
    await expect(page.locator('.acs-histogram__bin').nth(8)).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#acs-dock-caption')).toContainText('3 streets');
    await expect.poll(() => urlParam(page, 'dock')).toBeNull();
  });

  test('a searched place can be taken back off the map (#5321)', async ({page}) => {
    await page.goto('/accessScore');
    await waitForAppReady(page);
    await waitForTool(page);

    const pin = page.locator('.ps-search-pin');
    const input = page.locator('#labelmap-search-box input[role="combobox"]');
    await selectPlace(page);
    await expect(pin).toHaveCount(1);
    await expect(pin).toHaveAccessibleName('Fixture Library');

    // The search box's own ✕ is the pointer route: it drops the pin along with the text.
    await page.locator('mapbox-search-box [aria-label="Clear"]').click();
    await expect(pin).toHaveCount(0);
    await expect(input).toHaveValue('');

    // Escape is the keyboard route to the same clear, and it works with focus in the search field.
    await selectPlace(page);
    await expect(pin).toHaveCount(1);
    await input.focus();
    await page.keyboard.press('Escape');
    await expect(pin).toHaveCount(0);
  });

  test('the pin opens the invitation and focuses its button; only the button leaves for Explore (#5321)',
    async ({page}) => {
      await page.goto('/accessScore');
      await waitForAppReady(page);
      await waitForTool(page);
      await selectPlace(page);

      const pin = page.locator('.ps-search-pin');
      const button = page.locator('.ps-explore-here-popup .explore-here-button');
      await pin.click();
      await expect(button).toBeVisible();
      await expect(button).toBeFocused();
      await expect(page).toHaveURL(/\/accessScore/);

      // Escape steps back out to the pin, leaving the place in place.
      await page.keyboard.press('Escape');
      await expect(button).toHaveCount(0);
      await expect(pin).toBeFocused();

      await pin.click();
      await button.click();
      // The server re-encodes the space on its way in, so match either spelling.
      await expect(page).toHaveURL(/\/explore\?lat=40\.8805&lng=-74\.0105&placeName=Fixture(%20|\+)Library/);
    });

  test('Escape that closes the search suggestions keeps the searched place (#5321)', async ({page, context}) => {
    // Registered after beforeEach's stubMapbox, so it wins over the 204 catch-all for suggest requests only. Typing
    // is the point here: the list has to be opened by the real Search JS for its own Escape handler to be in play.
    await context.route(/https:\/\/api\.mapbox\.com\/search\/searchbox\/v1\/suggest.*/, (route) => route.fulfill({
      json: {
        suggestions: [{name: 'Second Library', mapbox_id: 'fixture-2', feature_type: 'poi',
          place_formatted: 'Teaneck, NJ', full_address: '2 Cedar Ln, Teaneck, NJ 07666'}],
        attribution: 'fixture', url: 'fixture',
      },
    }));
    await page.goto('/accessScore');
    await waitForAppReady(page);
    await waitForTool(page);

    await selectPlace(page);
    const pin = page.locator('.ps-search-pin');
    await expect(pin).toHaveCount(1);

    const input = page.locator('#labelmap-search-box input[role="combobox"]');
    // Typed over the selected text rather than after emptying the box: the SDK treats an emptied box as its ✕.
    await input.selectText();
    await input.pressSequentially('Second Lib', {delay: 40});
    const option = page.locator('[role="option"]').filter({hasText: 'Second Library'});
    await expect(option).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(option).toBeHidden();
    await expect(pin).toHaveCount(1);
    await expect(input).toHaveValue('Second Lib');

    // The list is closed now, so the next Escape is the clear.
    await page.keyboard.press('Escape');
    await expect(pin).toHaveCount(0);
  });

  test('the places layer starts folded and off, and its toggles reach the map and the URL (#5311)', async ({page, consoleErrors}) => {
    await page.goto('/accessScore');
    await waitForAppReady(page);
    await waitForTool(page);
    await page.waitForFunction(() => document.querySelector('.acs-place-row[data-category="transit"] .acs-place__count')?.textContent === '1');

    // Folded like the weights, and nothing on: the scores are the map until a reader adds places.
    const fold = page.locator('#acs-places-toggle');
    await expect(fold).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('#acs-place-categories')).toBeHidden();
    await expect(page.locator('#acs-places-summary')).toHaveText('');
    const visibility = () => page.evaluate(() => ({
      school: window.accessScore.map.getLayoutProperty('acs-places-school', 'visibility'),
      transit: window.accessScore.map.getLayoutProperty('acs-places-transit', 'visibility'),
    }));
    expect(await visibility()).toEqual({school: 'none', transit: 'none'});
    expect(await urlParam(page, 'pc')).toBeNull();

    // The catalog is the backend's, so the row count is read from it rather than repeated here.
    const config = await (await page.request.get('/v3/api/accessScoreConfig')).json();
    const total = config.place_categories.length;

    await fold.click();
    await expect(fold).toHaveAttribute('aria-expanded', 'true');
    const rows = page.locator('.acs-place-row');
    await expect(rows).toHaveCount(total);
    await expect(rows.first()).toHaveAttribute('data-category', 'school');
    await expect(rows.first().locator('.acs-place__count')).toHaveText('1');
    await expect(rows.nth(1).locator('.acs-place__count')).toHaveText('0');
    await expect(page.locator('#acs-place-transit')).not.toBeChecked();

    // A ticked category shows at whatever zoom the map is at: the tool opens at city scale, and a reader who asks
    // for transit stops there should see them.
    await page.locator('#acs-place-transit').check();
    expect(await visibility()).toEqual({school: 'none', transit: 'visible'});
    await expect.poll(() => urlParam(page, 'pc')).toBe('transit');
    await expect(page.locator('#acs-places-summary')).toHaveText(`1 of ${total}`);

    // "Only" turns every other row off in one click; the heading's action reads "Select all" until every row is
    // on, and "Deselect all" then.
    const toggleAll = page.locator('#acs-places-toggle-all');
    await expect(toggleAll).toHaveText('Select all');
    await page.locator('.acs-place-row[data-category="school"]').hover();
    await page.locator('.acs-place-row[data-category="school"] .filter-sidebar__only').click();
    expect(await visibility()).toEqual({school: 'visible', transit: 'none'});
    await expect.poll(() => urlParam(page, 'pc')).toBe('school');
    await toggleAll.click();
    expect(await visibility()).toEqual({school: 'visible', transit: 'visible'});
    await expect.poll(() => urlParam(page, 'pc')).toBe('all');
    await expect(toggleAll).toHaveText('Deselect all');
    await expect(page.locator('#acs-places-summary')).toHaveText(`${total} of ${total}`);

    await toggleAll.click();
    expect(await visibility()).toEqual({school: 'none', transit: 'none'});
    await expect(page.locator('#acs-place-school')).not.toBeChecked();
    await expect.poll(() => urlParam(page, 'pc')).toBeNull();
    await expect(toggleAll).toHaveText('Select all');

    // A link with places on opens the fold, as one with custom weights opens the sliders.
    await page.goto('/accessScore?pc=school,transit');
    await waitForAppReady(page);
    await waitForTool(page);
    await expect(fold).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('#acs-place-transit')).toBeChecked();
    await expect.poll(visibility).toEqual({school: 'visible', transit: 'visible'});
    await page.locator('#acs-reset-all').click();
    await expect.poll(visibility).toEqual({school: 'none', transit: 'none'});
    await expect.poll(() => urlParam(page, 'pc')).toBeNull();
    expect(consoleErrors).toEqual([]);
  });

  test('a place card is its nearest street\'s card headed by the place, and round-trips through the URL (#5311)',
    async ({page, consoleErrors}) => {
      await page.goto('/accessScore');
      await waitForAppReady(page);
      await waitForTool(page);
      await page.waitForFunction(() => window.accessScore.placesLayer.place(1) !== null);

      await page.evaluate(() => window.accessScore.selectPlace(1));
      const card = page.locator('#acs-panel');
      await expect(card.locator('#acs-panel-title')).toHaveText('Fixture High School');
      await expect(card.locator('#acs-panel-meta')).toHaveText('Schools · Fixture · Neighborhood Report');
      // The street panel's shape, headed by the place: the street, the score, and what drives it (#5748).
      await expect(card.locator('.acs-panel__place-street')).toContainText('Nearest street · Cedar Lane · Street 1 ·');
      await expect(card.locator('.acs-panel__score')).toHaveText('81.8/ 100');
      await expect(card.locator('#acs-panel-rows-title')).toHaveText('What drives this score');
      await expect(card.locator('.acs-row')).toHaveCount(1);
      await expect(card.locator('[data-acs-hop="ExploreHere"]')).toHaveAttribute('href', '/explore?lat=40.88050&lng=-74.00890');
      // A place is not a street selection: it never lands in `sel`, and the dock keeps its city scope.
      await expect.poll(() => urlParam(page, 'place')).toBe('40.88050,-74.00890');
      await expect.poll(() => urlParam(page, 'placeName')).toBe('Fixture High School');
      expect(await urlParam(page, 'sel')).toBeNull();

      await page.locator('#acs-weights-toggle').click();
      await page.locator('#acs-weight-CurbRamp').fill('0');
      await expect(card.locator('.acs-panel__score')).toHaveText('50.0/ 100');
      expect(await urlParam(page, 'sel')).toBeNull();

      // A place with no street near it says so; an unnamed one is titled by its category, and one on an unaudited
      // street has no score and nothing to explain.
      await page.evaluate(() => window.accessScore.selectPlace(3));
      await expect(card.locator('#acs-panel-title')).toHaveText('Transit stops');
      await expect(card.locator('#acs-panel-meta')).toHaveText('Fixture · Neighborhood Report');
      await expect(card.locator('.acs-panel__score')).toHaveText('Not explored yet');
      await expect(card.locator('.acs-row')).toHaveCount(0);
      await page.evaluate(() => window.accessScore.selectPlace(2));
      await expect(card).toContainText('No street within 250 m.');
      await expect(card.locator('.acs-panel__score')).toHaveCount(0);

      // A shared link reopens the marker's panel without a click, and draws its category so it sits on a marker.
      await page.goto('/accessScore?place=40.88050,-74.00890&placeName=Fixture+High+School');
      await waitForAppReady(page);
      await waitForTool(page);
      await expect(page.locator('#acs-panel-title')).toHaveText('Fixture High School');
      await expect(page.locator('#acs-place-school')).toBeChecked();
      await expect.poll(() => urlParam(page, 'pc')).toBe('school');
      expect(consoleErrors).toEqual([]);
    });

  test.describe('the neighborhood panel (#6152)', () => {
    test.beforeEach(async ({context}) => {
      await stubRegionGrades(context);
      // The street panel a hand-off opens draws its street's profile.
      await context.route('**/v3/api/streetGrade*', (route) => route.fulfill({json: {
        street_edge_id: 2, profile: {spacing_meters: 50, elevations_meters: [100, 102, 104]},
      }}));
    });

    test('a ranked click opens it framed in view and folds the dock, a close restores it, and a re-score keeps it',
      async ({page, consoleErrors}) => {
        for (const size of [{width: 1440, height: 900}, {width: 1100, height: 800}]) {
          await page.setViewportSize(size);
          await page.goto('/accessScore?unit=regions');
          await waitForAppReady(page);
          await waitForTool(page);
          const toggle = page.locator('#acs-dock-toggle');
          await expect(toggle).toHaveAttribute('aria-expanded', 'true');
          await page.locator('.acs-rank__row[data-row-id="2"]').click();
          const panel = page.locator('#acs-panel');
          await expect(panel).toBeVisible();
          await expect(page.locator('.acs-popup')).toHaveCount(0);
          await expect(toggle).toHaveAttribute('aria-expanded', 'false');
          await expect.poll(() => urlParam(page, 'sel')).toBe('2');
          await expect.poll(() => regionInView(page, 2), {message: `${size.width}×${size.height}`}).toBe(true);
          // Both header buttons sit inside the window (the issue's first complaint).
          for (const hop of ['OpenReport_value=neighborhood', 'ExploreHere']) {
            const box = await panel.locator(`[data-acs-hop="${hop}"]`).boundingBox();
            expect(box.y + box.height).toBeLessThanOrEqual(size.height);
            expect(box.x + box.width).toBeLessThanOrEqual(size.width);
          }

          // A step to the next in rank replaces it in the open panel, framed the same way.
          await panel.locator('[data-acs-step="worse"]').click();
          await expect(page.locator('#acs-panel-title')).toHaveText('Fixture');
          await expect(panel.locator('[data-acs-step="better"]')).toBeFocused();
          await expect.poll(() => regionInView(page, 1)).toBe(true);

          // Closing gives back the dock the panel folded.
          await page.locator('#acs-panel-close').click();
          await expect(panel).toBeHidden();
          await expect(toggle).toHaveAttribute('aria-expanded', 'true');
          await expect.poll(() => urlParam(page, 'sel')).toBeNull();
        }

        // Opened again and the dock reopened by the reader: the next neighborhood leaves it open.
        const toggle = page.locator('#acs-dock-toggle');
        await page.locator('.acs-rank__row[data-row-id="1"]').click();
        await expect(toggle).toHaveAttribute('aria-expanded', 'false');
        await toggle.click();
        await expect(toggle).toHaveAttribute('aria-expanded', 'true');
        await page.locator('.acs-rank__row[data-row-id="2"]').click();
        await expect(page.locator('#acs-panel-title')).toHaveText('Second');
        await expect(toggle).toHaveAttribute('aria-expanded', 'true');

        // A slider move re-scores the open neighborhood in place.
        const score = page.locator('#acs-panel .acs-panel__score');
        const before = await score.textContent();
        await page.locator('#acs-weights-toggle').click();
        await page.locator('#acs-weight-CurbRamp').fill('0');
        await page.locator('#acs-weight-CurbRamp').dispatchEvent('input');
        await page.locator('#acs-weight-CurbRamp').dispatchEvent('change');
        await expect(page.locator('#acs-panel')).toBeVisible();
        await expect(score).not.toHaveText(before);
        await expect(page.locator('#acs-panel .acs-card__stamp')).toBeVisible();
        expect(consoleErrors).toEqual([]);
      });

    test('a deep link opens it without taking focus, and the reader\'s unit switch closes it', async ({page}) => {
      await page.goto('/accessScore?unit=regions&sel=1');
      await waitForAppReady(page);
      await waitForTool(page);
      await expect(page.locator('#acs-panel')).toBeVisible();
      await expect(page.locator('#acs-panel-eyebrow')).toHaveText('Neighborhood');
      await expect(page.locator('#acs-panel-title')).not.toBeFocused();
      await page.locator('label[for="acs-unit-streets"]').click();
      await expect(page.locator('#acs-panel')).toBeHidden();
      await expect.poll(() => urlParam(page, 'sel')).toBeNull();
    });

    test('a street in it opens the street panel, and the street\'s neighborhood name comes back, unlogged as Unit',
      async ({page, consoleErrors}) => {
        await page.goto('/accessScore?unit=regions&sel=1');
        await waitForAppReady(page);
        await waitForTool(page);
        const activities = logActivities(page);
        // A brush in the neighborhoods' terms means nothing among streets, so the hand-off clears it. The panel
        // folded the dock to open; the reader unfolds it to brush.
        await page.locator('#acs-dock-toggle').click();
        await page.locator('.acs-histogram__bin').nth(4).click();
        await expect.poll(() => urlParam(page, 'b')).not.toBeNull();

        const streets = page.locator('#acs-panel .acs-region__street');
        // The fixture's lowest scorer is the all-obstacle street 2.
        await expect(streets.first()).toHaveAttribute('data-acs-open-street', '2');
        await streets.first().click();
        await expect(page.locator('#acs-panel')).not.toHaveAttribute('data-acs-kind', 'region');
        await expect(page.locator('#acs-panel-title')).toContainText('Teaneck Road');
        await expect.poll(() => Promise.all(['unit', 'sel', 'b'].map((name) => urlParam(page, name))))
          .toEqual([null, '2', null]);
        expect(await dimOf(page, 'acs-streets', 2)).toBe(false);

        await page.locator('#acs-panel .acs-panel__region-link').click();
        await expect(page.locator('#acs-panel')).toHaveAttribute('data-acs-kind', 'region');
        await expect(page.locator('#acs-panel-title')).toBeFocused();
        await expect.poll(() => Promise.all(['unit', 'sel'].map((name) => urlParam(page, name))))
          .toEqual(['regions', '1']);
        await expect.poll(() => activities).toContain('Click_module=AccessScore_PanelStreetRegion_regionId_value=1');
        expect(activities.some((a) => a.startsWith('Click_module=AccessScore_Unit'))).toBe(false);
        expect(consoleErrors).toEqual([]);
      });

    test('an unscored neighborhood leads with Help explore, and a place replaces it without unfolding the dock',
      async ({page}) => {
        await page.goto('/accessScore?unit=regions');
        await waitForAppReady(page);
        await waitForTool(page);
        await page.locator('.acs-rank__row[data-row-id="3"]').click();
        const actions = page.locator('#acs-panel-actions a');
        await expect(actions.first()).toHaveAttribute('data-acs-hop', 'HelpExplore');
        // Read, never followed: Explore builds a pano.
        await expect(actions.first()).toHaveAttribute('href', '/explore?regionId=3');
        await expect(page.locator('#acs-panel .acs-card__state')).toHaveText('Not scored yet');

        await page.evaluate(() => window.accessScore.selectPlace(1));
        await expect(page.locator('#acs-panel-title')).toHaveText('Fixture High School');
        await expect(page.locator('#acs-dock-toggle')).toHaveAttribute('aria-expanded', 'false');
        // A place card stays through the unit switch.
        await page.locator('label[for="acs-unit-streets"]').click();
        await expect(page.locator('#acs-panel-title')).toHaveText('Fixture High School');
      });

    test('a pressed driver row keeps the photos and the dots to its type, and releasing gives every type back',
      async ({page}) => {
        await page.goto('/accessScore?unit=regions&sel=1');
        await waitForAppReady(page);
        await waitForTool(page);
        const row = page.locator('#acs-panel [data-acs-driver="Obstacle"]');
        await row.click();
        await expect(row).toHaveAttribute('aria-pressed', 'true');
        expect(await page.evaluate(() => window.accessScore.clusterLayer.onlyType)).toBe('Obstacle');
        await expect(page.locator('#acs-panel .acs-photos__item')).toHaveCount(1);
        await expect(page.locator('#acs-panel .acs-photos__item')).toHaveAttribute('data-label-id', '13');
        await row.click();
        await expect(row).toHaveAttribute('aria-pressed', 'false');
        expect(await page.evaluate(() => window.accessScore.clusterLayer.onlyType)).toBeNull();
        await expect(page.locator('#acs-panel .acs-photos__item')).toHaveCount(2);
      });

    test('the host logs one open per opening and each rank step, and a close puts focus back on the ranked row',
      async ({page}) => {
        await page.goto('/accessScore?unit=regions');
        await waitForAppReady(page);
        await waitForTool(page);
        const activities = logActivities(page);
        const opens = () => activities.filter((a) => a === 'Click_module=AccessScore_Panel_value=open').length;
        await page.locator('.acs-rank__row[data-row-id="2"]').click();
        await expect(page.locator('#acs-panel-title')).toHaveText('Second');
        await page.locator('#acs-panel [data-acs-step="worse"]').click();
        await expect(page.locator('#acs-panel-title')).toHaveText('Fixture');
        await expect.poll(() => activities).toContain('Click_module=AccessScore_PanelRegionStep_value=worse');
        await expect.poll(opens).toBe(1);
        // Closed from the keyboard, focus goes back to the ranked row that opened it, and stays there through the
        // rank list's redraw for the cleared selection.
        await page.keyboard.press('Escape');
        await expect(page.locator('#acs-panel')).toBeHidden();
        const opener = page.locator('#acs-rank-bars [data-row-id="2"]');
        await expect(opener).toBeFocused();
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        await expect(opener).toBeFocused();

        // A place's card, then its neighborhood's name: one panel, one open, the view changed in place.
        await page.evaluate(() => window.accessScore.selectPlace(1));
        await expect(page.locator('#acs-panel-title')).toHaveText('Fixture High School');
        await expect.poll(opens).toBe(2);
        await page.locator('#acs-panel .acs-panel__region-link').click();
        await expect(page.locator('#acs-panel')).toHaveAttribute('data-acs-kind', 'region');
        await expect.poll(() => activities).toContain('Click_module=AccessScore_PanelStreetRegion_regionId_value=1');
        expect(opens()).toBe(2);
      });

    test('a place\'s neighborhood name, opened in the Neighborhoods unit, keeps the brush that still applies',
      async ({page}) => {
        await page.goto('/accessScore?unit=regions');
        await waitForAppReady(page);
        await waitForTool(page);
        await page.locator('.acs-histogram__bin').nth(4).click();
        await expect.poll(() => urlParam(page, 'b')).not.toBeNull();
        const brush = await urlParam(page, 'b');
        await page.evaluate(() => window.accessScore.selectPlace(1));
        await expect(page.locator('#acs-panel-title')).toHaveText('Fixture High School');
        await page.locator('#acs-panel .acs-panel__region-link').click();
        await expect(page.locator('#acs-panel')).toHaveAttribute('data-acs-kind', 'region');
        await expect.poll(() => urlParam(page, 'sel')).toBe('1');
        // No unit changed, so the brush over the neighborhoods' scores means what it did.
        expect(await urlParam(page, 'b')).toBe(brush);
      });

    test('a pinned row keeps the cluster sheet\'s arrows to the dots it leaves drawn', async ({page}) => {
      await page.goto('/accessScore?unit=regions&sel=1');
      await waitForAppReady(page);
      await waitForTool(page);
      const cluster = (id, type, street, labelIds) => ({
        label_cluster_id: id, label_type: type, street_edge_id: street, intersection_id: null, region_id: 1,
        median_severity: 1, cluster_size: labelIds.length, label_ids: labelIds,
        coordinates: [-74.01 + street * 0.001, 40.8805],
      });
      const open = (props) => page.evaluate((p) => window.accessScore.selectCluster(p), props);
      const sheet = page.locator('.acs-sheet');
      const next = sheet.locator('.acs-sheet__paging--next');
      // Unpinned, once the clusters load, next from the curb ramps reaches the obstacles.
      await open(cluster(1, 'CurbRamp', 1, [11]));
      await expect(next).toBeEnabled();
      await page.keyboard.press('Escape');
      await expect(sheet).toBeHidden();
      // With Curb Ramp pinned the obstacle dot is not drawn, so the arrows must not tour to it.
      const row = page.locator('#acs-panel [data-acs-driver="CurbRamp"]');
      await row.click();
      await expect(row).toHaveAttribute('aria-pressed', 'true');
      await open(cluster(1, 'CurbRamp', 1, [11]));
      await expect(sheet.locator('.acs-sheet__title')).toContainText('Curb Ramp');
      await expect(next).toBeDisabled();
      await page.keyboard.press('Escape');
      // Released, every dot is drawn and toured again.
      await row.click();
      await expect(row).toHaveAttribute('aria-pressed', 'false');
      await open(cluster(1, 'CurbRamp', 1, [11]));
      await expect(next).toBeEnabled();
    });

    test('a row pinned below the cluster floor brings back the spent zoom hint, which says why no dots show',
      async ({page}) => {
        await page.goto('/accessScore?unit=regions&sel=1');
        await waitForAppReady(page);
        await waitForTool(page);
        const pill = page.locator('.map-status-pill');
        // Out past the floor the hint shows once; the reader closes it, so it is spent for the visit.
        await page.evaluate(() => window.accessScore.map.jumpTo({zoom: 12}));
        await expect(pill).toBeVisible();
        await pill.locator('.map-status-pill__close').click();
        await expect(pill).toBeHidden();
        await page.locator('#acs-panel [data-acs-driver="Obstacle"]').click();
        await expect(pill).toBeVisible();
        await expect(pill).toContainText('Zoom in to see the label clusters');
      });
  });
});
