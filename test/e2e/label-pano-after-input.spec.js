/**
 * A label opened straight from a link (`/label/:id`, `/labelMap?labelId=`) builds its pano only once a person does
 * something on the page (#6161): a crawler loads those links by the thousand without touching one, and Google bills
 * every panorama built. Until the first real input the card shows the label's saved crop, or a "Show imagery"
 * button when it has none. The Google Maps stub stands in for Street View and marks the element each panorama is
 * built in.
 */
const {test, expect, stubMapbox, serveAnyPano, waitForAppReady, firstGalleryLabelId, withoutMissingBackups}
  = require('./fixtures');

// What the Google Maps stub leaves on an element a StreetViewPanorama was built in.
const BUILT_PANO = '[data-google-maps-stub="streetview"]';

/**
 * Finds a label and rewrites its payload as a live one, which the stub then answers for. Every pano CI's seed names
 * is expired, and an expired label is shown from our own copy, which was never the billed path.
 * @param {import('@playwright/test').Page} page - The test's page.
 * @param {import('@playwright/test').BrowserContext} context - The page's context.
 * @param {Object} [opts] - Options.
 * @param {boolean} [opts.withoutCrop=false] - Take the label's saved crop out of its payload.
 * @returns {Promise<{labelId: string, hasCrop: () => boolean}>} The label, and whether its payload carried a crop.
 */
async function liveLabel(page, context, {withoutCrop = false} = {}) {
  test.slow();
  await stubMapbox(context);
  await serveAnyPano(context);
  let crop = null;
  await context.route('**/label/id/*', async (route) => {
    const response = await route.fetch();
    const label = await response.json();
    crop = withoutCrop ? null : label.crop_url;
    await route.fulfill({response, json: {...label, expired: false, crop_url: crop}});
  });
  const labelId = await firstGalleryLabelId(page, context);
  return {labelId, hasCrop: () => Boolean(crop)};
}

/**
 * Checks the card is showing the label without a pano: its crop when it has one, "Show imagery" otherwise.
 * @param {import('@playwright/test').Locator} card - The label card.
 * @param {boolean} hasCrop - Whether the label has a saved crop.
 */
async function expectStillOnly(card, hasCrop) {
  await expect(card.locator('.label-detail__title')).not.toBeEmpty();
  if (hasCrop) {
    await expect(card.locator('#pano-fallback-image')).toBeVisible();
    await expect(card.locator('#pano-fallback-marker')).toBeVisible();
  } else {
    await expect(card.getByRole('button', {name: 'Show imagery'})).toBeVisible();
  }
  await expect(card.locator('.label-detail__pano-loading')).toBeHidden();
  await expect(card.locator(BUILT_PANO)).toHaveCount(0);
}

/**
 * Checks the card has swapped to the live pano.
 * @param {import('@playwright/test').Locator} card - The label card.
 */
async function expectLivePano(card) {
  await expect(card.locator(BUILT_PANO)).toHaveCount(1, {timeout: 30_000});
  await expect(card.locator('.label-detail__pano-loading')).toBeHidden({timeout: 30_000});
  await expect(card.locator('#pano')).toBeVisible();
  await expect(card.locator('#pano-fallback-container')).toBeHidden();
  await expect(card.locator('#pano-waiting')).toBeHidden();
}

test.describe('a label opened from a link', () => {
  test('/label/:id shows the crop until the first mouse move, then the pano', async ({page, context,
    consoleErrors}) => {
    const {labelId, hasCrop} = await liveLabel(page, context);
    await page.goto(`/label/${labelId}`);
    await waitForAppReady(page);
    const card = page.locator('.spotlight__detail');

    await expectStillOnly(card, hasCrop());
    // Scrolling is what a crawler does too, so it must not count.
    await page.evaluate(() => window.scrollTo(0, 400));
    await page.evaluate(() => new Promise((resolve) => {
      setTimeout(resolve, 500);
    }));
    await expect(card.locator(BUILT_PANO)).toHaveCount(0);

    await page.mouse.move(40, 40);
    await expectLivePano(card);
    expect(withoutMissingBackups(consoleErrors)).toEqual([]);
  });

  test('/label/:id builds the pano on a key press', async ({page, context}) => {
    const {labelId, hasCrop} = await liveLabel(page, context);
    await page.goto(`/label/${labelId}`);
    await waitForAppReady(page);
    const card = page.locator('.spotlight__detail');

    await expectStillOnly(card, hasCrop());
    await page.keyboard.press('Tab');
    await expectLivePano(card);
  });

  test('/label/:id with no saved crop offers "Show imagery", and pressing it builds the pano', async ({page,
    context, consoleErrors}) => {
    const {labelId} = await liveLabel(page, context, {withoutCrop: true});
    await page.goto(`/label/${labelId}`);
    await waitForAppReady(page);
    const card = page.locator('.spotlight__detail');

    await expectStillOnly(card, false);
    const logged = page.waitForRequest((request) => request.method() === 'POST'
      && (request.postData() || '').includes(`action=ShowImagery_labelId=${labelId}`));
    // By keyboard, since a mouse on its way to the button has already been the input.
    await card.getByRole('button', {name: 'Show imagery'}).press('Enter');
    await expectLivePano(card);
    await logged;
    expect(withoutMissingBackups(consoleErrors)).toEqual([]);
  });

  test('/labelMap?labelId= builds its map without waiting, and the pano on the first mouse move', async ({page,
    context}) => {
    const {labelId, hasCrop} = await liveLabel(page, context);
    await page.goto(`/labelMap?labelId=${labelId}`);
    await waitForAppReady(page);
    const card = page.locator('#label-modal');
    await expect(card).toBeVisible({timeout: 30_000});

    await expectStillOnly(card, hasCrop());
    // The page holds its map for a viewer that is being built; with none coming, it must not wait.
    await expect(page.locator('#labelmap-choropleth .mapboxgl-canvas')).toBeVisible({timeout: 30_000});
    await expect(card.locator(BUILT_PANO)).toHaveCount(0);

    await page.mouse.move(40, 40);
    await expectLivePano(card);
  });
});
