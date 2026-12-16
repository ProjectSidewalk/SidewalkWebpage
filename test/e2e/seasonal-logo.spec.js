/**
 * Seasonal logo decorations (#6185, models.utils.SeasonalTheme). SeasonalThemeSpec covers which season a date gets;
 * only a browser can say the season's files were served (a wrong path is a broken image with a clean console) and
 * that the padded navbar art leaves the wordmark exactly where the plain logo puts it. Gallery is used because it
 * carries both the navbar and the full-page loading icon.
 */
const {test, expect, stubMapbox, waitForAppReady} = require('./fixtures');
const {PAGES} = require('./pages');

const GALLERY = PAGES.find((p) => p.path === '/gallery');

/**
 * Opens Gallery with a `?season=` override. Not loadAndSettle: Gallery rewrites its URL to its own filter state,
 * which drops the override, and loadAndSettle reads that as a redirect.
 * @param {import('@playwright/test').Page} page - The page to load into.
 * @param {import('@playwright/test').BrowserContext} context - Its context, for the page table's stubs.
 * @param {string} season - A SeasonalTheme season id, or 'none'.
 * @returns {Promise<void>}
 */
async function openWithSeason(page, context, season) {
  if (GALLERY.mapbox) await stubMapbox(context);
  const response = await page.goto(`/gallery?season=${season}`);
  expect(response.status()).toBeLessThan(400);
  await waitForAppReady(page);
}

/**
 * Whether an image finished loading with real pixels.
 * @param {import('@playwright/test').Locator} img - The image.
 * @returns {Promise<boolean>}
 */
async function loaded(img) {
  return img.evaluate((el) => el.complete && el.naturalWidth > 0);
}

// Each season's navbar logo and loading icon (#6195) come from the same art, so they're served as a pair.
const SEASONS = [
  {season: 'christmas', navbar: 'navbar-christmas', loader: 'seasonal/loader-christmas'},
  // The navbar hat is too small for the year's digits, so one navbar file serves every year; the loader has them.
  {season: 'new-year', navbar: 'navbar-new-year', loader: 'seasonal/loader-new-year-\\d{4}'},
  {season: 'earth-day', navbar: 'navbar-earth-day', loader: 'seasonal/loader-earth-day'},
];

/**
 * The full-page loading icon, checked to be served from the expected file and to have loaded.
 * @param {import('@playwright/test').Page} page - The page.
 * @param {string} file - Its path under images/, without `.svg`, as a regex source.
 * @returns {Promise<void>}
 */
async function expectLoader(page, file) {
  // A staged build serves files under their digest, `<digest>-<name>.svg`; the dev server under the plain name.
  const loader = page.locator('#loading-animation .ps-loading-logo img');
  await expect(loader).toHaveCount(1);
  const slash = file.lastIndexOf('/') + 1;
  const src = `/images/${file.slice(0, slash)}(?:[0-9a-f]+-)?${file.slice(slash)}\\.svg$`;
  await expect(loader).toHaveAttribute('src', new RegExp(src));
  await expect(loader).toHaveAttribute('alt', /^Loading/);
  expect(await loaded(loader), `${file} did not load`).toBe(true);
}

for (const s of SEASONS) {
  test(`?season=${s.season} serves its navbar logo and loading icon`, async ({page, context}) => {
    await openWithSeason(page, context, s.season);
    const logo = page.locator('#navbar-brand img');
    await expect(logo).toHaveAttribute('src', new RegExp(`/seasonal/(?:[0-9a-f]+-)?${s.navbar}\\.svg$`));
    await expect(logo).toHaveAttribute('alt', 'Project Sidewalk Logo');
    expect(await loaded(logo), `${s.navbar} did not load`).toBe(true);
    await expectLoader(page, s.loader);
  });
}

test('outside every season the plain loading icon is served', async ({page, context}) => {
  await openWithSeason(page, context, 'none');
  await expectLoader(page, 'loader');
});

test('the seasonal navbar art puts the wordmark where the plain logo does', async ({page, context}) => {
  await openWithSeason(page, context, 'none');
  const plainLogo = page.locator('#navbar-brand img');
  await expect(plainLogo).not.toHaveClass(/navbar-logo--seasonal/);
  const plain = await plainLogo.boundingBox();

  await openWithSeason(page, context, 'christmas-eve');
  const seasonal = await page.locator('#navbar-brand img').boundingBox();
  // The art is padded on the top and left only, so its right and bottom edges are the wordmark's.
  expect(Math.abs((seasonal.x + seasonal.width) - (plain.x + plain.width))).toBeLessThanOrEqual(1);
  expect(Math.abs((seasonal.y + seasonal.height) - (plain.y + plain.height))).toBeLessThanOrEqual(1);
});
