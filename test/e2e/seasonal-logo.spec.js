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

const HAT_SEASONS = [
  {season: 'christmas', navbar: 'navbar-christmas', hat: 'loader-hat-santa'},
  {season: 'new-year', navbar: 'navbar-new-year-\\d{4}', hat: 'loader-hat-party-\\d{4}'},
  {season: 'halloween', navbar: 'navbar-halloween', hat: 'loader-hat-witch'},
];

for (const s of HAT_SEASONS) {
  test(`?season=${s.season} serves its navbar logo and loading-icon hat`, async ({page, context}) => {
    await openWithSeason(page, context, s.season);
    // A staged build serves files under their digest, `<digest>-<name>.svg`; the dev server under the plain name.
    const logo = page.locator('#navbar-brand img');
    await expect(logo).toHaveAttribute('src', new RegExp(`/seasonal/(?:[0-9a-f]+-)?${s.navbar}\\.svg$`));
    await expect(logo).toHaveAttribute('alt', 'Project Sidewalk Logo');
    expect(await loaded(logo), `${s.navbar} did not load`).toBe(true);

    const hat = page.locator('#loading-animation .ps-loading-logo__hat');
    await expect(hat).toHaveAttribute('src', new RegExp(`/seasonal/(?:[0-9a-f]+-)?${s.hat}\\.svg$`));
    // Decoration only: the WebP beside it already says "Loading".
    await expect(hat).toHaveAttribute('alt', '');
    await expect(hat).toHaveAttribute('aria-hidden', 'true');
    expect(await loaded(hat), `${s.hat} did not load`).toBe(true);
  });
}

test('a season that recolours the sidewalk decorates the navbar but puts no hat on the loading icon',
  async ({page, context}) => {
    await openWithSeason(page, context, 'earth-day');
    await expect(page.locator('#navbar-brand img')).toHaveAttribute('src', /\/seasonal\/(?:[0-9a-f]+-)?navbar-earth-day\.svg$/);
    await expect(page.locator('.ps-loading-logo__hat')).toHaveCount(0);
  });

test('the seasonal navbar art puts the wordmark where the plain logo does', async ({page, context}) => {
  await openWithSeason(page, context, 'none');
  const plainLogo = page.locator('#navbar-brand img');
  await expect(plainLogo).not.toHaveClass(/navbar-logo--seasonal/);
  await expect(page.locator('.ps-loading-logo__hat')).toHaveCount(0);
  const plain = await plainLogo.boundingBox();

  await openWithSeason(page, context, 'christmas-eve');
  const seasonal = await page.locator('#navbar-brand img').boundingBox();
  // The art is padded on the top and left only, so its right and bottom edges are the wordmark's.
  expect(Math.abs((seasonal.x + seasonal.width) - (plain.x + plain.width))).toBeLessThanOrEqual(1);
  expect(Math.abs((seasonal.y + seasonal.height) - (plain.y + plain.height))).toBeLessThanOrEqual(1);
});
