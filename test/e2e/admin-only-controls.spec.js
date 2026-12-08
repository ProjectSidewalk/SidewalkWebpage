/**
 * The admin-only controls of #6105 in a real browser: the marked `.ps-admin-only` block on Gallery, the public Label
 * Map and the admin Map tab, the "Placed by" source filter, and the "Include low-quality users" toggle.
 *
 * The server specs (GalleryPageSpec, LabelMapPageSpec) pin who gets the block and what the page carries; the jsdom
 * suites pin each class's logic. What only a browser shows is the pieces wired together: a change reaching the card
 * query or the map's counts, the address bar following it, the pill's tooltip by keyboard, and the block's layout.
 *
 * The label feeds are answered with a three-label fixture (a person's, the AI's, and a low-quality user's), placed
 * at the centre of whatever bbox the map asks for, so the counts are exact on a seeded schema and on CI's empty one.
 * The Gallery cards come from the database, so those tests read the request, never the cards.
 *
 * No test opens a label card: Google is stubbed suite-wide anyway, but nothing here needs a pano.
 */
const AxeBuilder = require('@axe-core/playwright').default;
const base = require('./fixtures');
const {expect, signInAsAdmin, stubMapbox, stubMapBaseLayers, waitForAppReady} = base;

/**
 * The suite's test, plus an `asAdmin` option: set, the page's context starts signed in as the admin. One sign-in
 * per worker, as admin-pages.spec.js does, since one per test spends the hourly login limit in a few reruns.
 */
const test = base.test.extend({
  asAdmin: [false, {option: true}],
  adminState: [async ({browser}, use, workerInfo) => {
    const context = await browser.newContext({baseURL: workerInfo.project.use.baseURL});
    await signInAsAdmin(context);
    const state = await context.storageState();
    await context.close();
    await use(state);
  }, {scope: 'worker'}],
  storageState: async ({asAdmin, storageState, adminState}, use) => use(asAdmin ? adminState : storageState),
});

/** Where the screenshots of the three blocks go, for a human to look over. */
const SHOTS = 'test-results/admin-only-controls';

/**
 * One label in the shape both map feeds serve, admin fields included (the public map ignores them).
 * @param {number} id - Its label_id.
 * @param {[number, number]} lngLat - Where it sits.
 * @param {object} props - Overrides.
 * @returns {object} A GeoJSON feature.
 */
function feature(id, lngLat, props) {
  return {
    type: 'Feature',
    geometry: {type: 'Point', coordinates: lngLat},
    properties: {
      label_id: id, label_type: 'CurbRamp', severity: 1, correct: null, has_validations: false, ai_validation: null,
      expired: false, has_backup: false, high_quality_user: true, ai_generated: false, tags: [],
      audit_task_id: 1, has_admin_validation: false, ...props,
    },
  };
}

/**
 * Answers both label feeds with three CurbRamps at the centre of the requested bbox: a person's, the AI's, and one
 * from a low-quality user. With the defaults (everyone, high-quality only) two of them show.
 * @param {import('@playwright/test').BrowserContext} context - The context to stub.
 */
async function serveThreeLabels(context) {
  await context.route('**/labels/all*', (route) => {
    const bbox = new URL(route.request().url()).searchParams.get('bbox');
    const [w, s, e, n] = bbox ? bbox.split(',').map(Number) : [-122.34, 47.6, -122.32, 47.62];
    const centre = [(w + e) / 2, (s + n) / 2];
    route.fulfill({json: {type: 'FeatureCollection', features: [
      feature(1, centre, {}),
      feature(2, centre, {ai_generated: true}),
      feature(3, centre, {high_quality_user: false}),
    ]}});
  });
}

/**
 * Opens a map page with the stubs and waits until its sidebar is live (the controls enable once labels load).
 * @param {import('@playwright/test').Page} page - The page.
 * @param {import('@playwright/test').BrowserContext} context - Its context.
 * @param {string} path - The page to open.
 */
async function openMap(page, context, path) {
  await stubMapbox(context);
  await stubMapBaseLayers(context);
  await serveThreeLabels(context);
  const response = await page.goto(path);
  expect(response.status(), `${path} responded ${response.status()}`).toBeLessThan(400);
  await waitForAppReady(page);
  await expect(page.locator('#CurbRamp-checkbox')).toBeEnabled();
}

/** The sidebar's CurbRamp count, as the visitor reads it. */
const curbRampCount = (page) => page.locator('[data-count-for="CurbRamp"]');

/**
 * Opens /gallery and returns the body of the first card query it sends.
 * @param {import('@playwright/test').Page} page - The page.
 * @param {string} [query] - The query string.
 * @returns {Promise<object>} The `/label/labels` request body.
 */
async function openGallery(page, query = '') {
  const first = page.waitForRequest((r) => r.method() === 'POST' && new URL(r.url()).pathname === '/label/labels');
  await page.goto(`/gallery${query}`);
  await waitForAppReady(page);
  return (await first).postDataJSON();
}

test.describe('as a non-admin', () => {
  test('/gallery shows no admin block, but a ?source= link still narrows the cards', async ({page}) => {
    const body = await openGallery(page, '?source=ai');
    await expect(page.locator('.ps-admin-only')).toHaveCount(0);
    expect(body.source).toBe('ai');
    expect(body).not.toHaveProperty('include_low_quality');
  });

  test('/labelMap shows no admin block, but a ?source= link still narrows the map', async ({page, context}) => {
    await openMap(page, context, '/labelMap?source=ai');
    await expect(page.locator('.ps-admin-only')).toHaveCount(0);
    await expect(curbRampCount(page)).toHaveText('1');
  });
});

test.describe('as an admin', () => {
  test.use({asAdmin: true});

  test('/gallery holds all three controls, and a source change asks for new cards and goes in the URL', async ({
    page,
  }) => {
    const firstBody = await openGallery(page);
    expect(firstBody).not.toHaveProperty('source');
    const block = page.locator('.ps-admin-only');
    await expect(block.locator('#gallery-sort')).toBeVisible();
    await expect(block.locator('#gallery-source')).toBeVisible();
    await expect(block.getByLabel('Include low-quality users')).toBeVisible();
    // The first card load disables the controls; the screenshot is of the block as an admin uses it.
    await expect(block.locator('#gallery-source')).toBeEnabled();
    await block.screenshot({path: `${SHOTS}/gallery.png`});

    const next = page.waitForRequest((r) => r.method() === 'POST' && new URL(r.url()).pathname === '/label/labels');
    await block.locator('#gallery-source').selectOption('human');
    expect((await next).postDataJSON().source).toBe('human');
    await expect(page).toHaveURL(/[?&]source=human\b/);

    const lowQuality = page.waitForRequest((r) => r.method() === 'POST'
      && new URL(r.url()).pathname === '/label/labels');
    await block.getByLabel('Include low-quality users').check();
    expect((await lowQuality).postDataJSON().include_low_quality).toBe(true);
    await expect(page).toHaveURL(/[?&]includeLowQuality=true\b/);
  });

  test('/gallery\'s "Admin" pill explains itself by keyboard, and the block passes axe', async ({page}) => {
    await openGallery(page);
    const pill = page.locator('.ps-admin-only__pill');
    await pill.focus();
    await expect(pill).toBeFocused();
    await page.keyboard.press('Enter');
    const card = page.locator('#ps-tooltip');
    await expect(card).toBeVisible();
    await expect(card).toHaveText('Only admins see this. Other users get the default.');
    await expect(pill).toHaveAttribute('aria-expanded', 'true');
    await page.keyboard.press('Escape');
    await expect(pill).toHaveAttribute('aria-expanded', 'false');

    const results = await new AxeBuilder({page}).include('.ps-admin-only').withTags(['wcag2a', 'wcag2aa']).analyze();
    expect(results.violations).toEqual([]);
  });

  // In forced colors the drawn box's fill is repainted, which hid the checked state, so the platform control returns.
  test('/gallery\'s low-quality checkbox is the platform control under forced colors', async ({page}) => {
    await page.emulateMedia({forcedColors: 'active'});
    await openGallery(page);
    const box = page.locator('.ps-admin-only').getByLabel('Include low-quality users');
    await expect(box).toHaveCSS('appearance', 'auto');
    await page.emulateMedia({forcedColors: 'none'});
    await expect(box).toHaveCSS('appearance', 'none');
  });

  // The #5967 contract, which gallery-sidebar.spec.js checks without the block, now that the block is taller.
  test.describe('on a short laptop window', () => {
    test.use({viewport: {width: 1366, height: 768}});

    test('/gallery\'s filter column still ends inside the window, last filter reachable', async ({page}) => {
      await openGallery(page);
      const bottom = await page.locator('.sidebar').evaluate((el) => el.getBoundingClientRect().bottom);
      expect(bottom).toBeLessThanOrEqual(page.viewportSize().height);
      const lastRow = page.locator('.sidebar .filter-sidebar__item').last();
      // The first card load holds the filters disabled, and focusing a disabled input does nothing.
      await expect(lastRow.locator('input')).toBeEnabled();
      await lastRow.locator('input').focus();
      await expect(lastRow.locator('.filter-sidebar__item-name')).toBeInViewport({ratio: 1});
      expect(await page.evaluate(() => window.scrollY), 'the page stayed where it was').toBe(0);
    });
  });

  test('/labelMap\'s block changes the counts, and only the source goes in the URL', async ({page, context}) => {
    await openMap(page, context, '/labelMap');
    const block = page.locator('.ps-admin-only');
    await expect(block.locator('#not-admin-validated')).toHaveCount(0);
    await expect(block.locator('#labelmap-source')).toBeEnabled();
    await block.screenshot({path: `${SHOTS}/labelmap.png`});
    await expect(curbRampCount(page)).toHaveText('2');

    await block.locator('#labelmap-source').selectOption('ai');
    await expect(curbRampCount(page)).toHaveText('1');
    await expect(page).toHaveURL(/[?&]source=ai\b/);

    await block.locator('#labelmap-source').selectOption('human');
    await block.getByLabel('Include low-quality users').check();
    await expect(curbRampCount(page)).toHaveText('2');
    await page.waitForTimeout(500); // Past the URL sync's debounce.
    expect(page.url()).toMatch(/[?&]source=human\b/);
    expect(page.url()).not.toMatch(/quality/i);
  });

  test('/admin/label-map\'s block holds all three controls', async ({page, context}) => {
    await openMap(page, context, '/admin/label-map');
    const block = page.locator('.ps-admin-only');
    await expect(block.locator('#labelmap-source')).toBeEnabled();
    await expect(block.locator('#include-low-quality')).toBeEnabled();
    await expect(block.locator('#not-admin-validated')).toBeEnabled();
    // The block's checkboxes get the sidebar's drawn 16px box, not the browser's native one.
    for (const id of ['#include-low-quality', '#not-admin-validated']) {
      await expect(block.locator(id)).toHaveCSS('appearance', 'none');
      await expect(block.locator(id)).toHaveCSS('width', '16px');
    }
    await block.screenshot({path: `${SHOTS}/admin-label-map.png`});
  });
});
