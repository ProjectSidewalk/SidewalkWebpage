/**
 * A label opened straight from a link (`/label/:id`, `?labelId=`) builds its pano only once a person does something
 * on the page (#6161): crawlers load those links by the thousand, and Google bills every panorama built. Until then
 * the card shows the label's saved crop, or a "Show imagery" button when it has none. The Google Maps stub stands
 * in for Street View and marks each element a panorama is built in.
 */
const {test, expect, stubMapbox, serveAnyPano, waitForAppReady, firstGalleryLabelId, forgetPersonActed,
  withoutMissingBackups, TRANSPARENT_PIXEL} = require('./fixtures');

// What the Google Maps stub leaves on an element a StreetViewPanorama was built in.
const BUILT_PANO = '[data-google-maps-stub="streetview"]';

// A crop the spec serves itself, so which labels have one on the connected database doesn't decide what runs.
const STAND_IN_CROP = '/cropImage/e2e-stand-in.png';

/**
 * Finds a label and rewrites its payload as a live one, which the stub then answers for. Every pano CI's seed names
 * is expired, and an expired label is shown from our own copy, which Google doesn't bill.
 * @param {import('@playwright/test').Page} page - The test's page.
 * @param {import('@playwright/test').BrowserContext} context - The page's context.
 * @param {Object} [opts] - Options.
 * @param {boolean} [opts.crop=true] - Whether the label has a saved crop.
 * @returns {Promise<string>} The label's id.
 */
async function liveLabel(page, context, {crop = true} = {}) {
  test.slow();
  await stubMapbox(context);
  await serveAnyPano(context);
  await context.route(`**${STAND_IN_CROP}`, (route) =>
    route.fulfill({body: TRANSPARENT_PIXEL, contentType: 'image/png'}));
  await context.route('**/label/id/*', async (route) => {
    const response = await route.fetch();
    const label = await response.json();
    await route.fulfill({response, json: {...label, expired: false, crop_url: crop ? STAND_IN_CROP : null}});
  });
  const labelId = await firstGalleryLabelId(page, context);
  // Loading Gallery moves the mouse, which is remembered (#6145). Left alone, the label would open as it does for
  // someone already using the site: with no wait.
  await forgetPersonActed(context);
  return labelId;
}

/**
 * Checks the card is showing the label without a pano: its crop when it has one, "Show imagery" otherwise.
 * @param {import('@playwright/test').Locator} card - The label card.
 * @param {Object} [opts] - Options.
 * @param {boolean} [opts.crop=true] - Whether the label has a saved crop.
 */
async function expectStillOnly(card, {crop = true} = {}) {
  await expect(card.locator('.label-detail__timestamp')).not.toBeEmpty();
  if (crop) {
    await expect(card.locator('#pano-fallback-image')).toBeVisible();
    await expect(card.locator('#pano-fallback-marker')).toBeVisible();
    await expect(card.locator('#pano-waiting')).toBeHidden();
  } else {
    await expect(card.getByRole('button', {name: 'Show imagery'})).toBeVisible();
    await expect(card.locator('#pano-fallback-container')).toBeHidden();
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
    const labelId = await liveLabel(page, context);
    await page.goto(`/label/${labelId}`);
    await waitForAppReady(page);
    const card = page.locator('.spotlight__detail');

    await expectStillOnly(card);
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

  test('/label/:id builds the pano without a wait for someone who has already acted on the site', async ({page,
    context, consoleErrors}) => {
    const labelId = await liveLabel(page, context);
    await page.goto('/terms');
    await waitForAppReady(page);
    // A key press and not the mouse, so no pointer is left over the label's page to move by itself.
    await page.keyboard.press('Shift');

    await page.goto(`/label/${labelId}`);
    await expectLivePano(page.locator('.spotlight__detail'));
    expect(withoutMissingBackups(consoleErrors)).toEqual([]);
  });

  test('/label/:id builds the pano on a key press', async ({page, context}) => {
    const labelId = await liveLabel(page, context);
    await page.goto(`/label/${labelId}`);
    await waitForAppReady(page);
    const card = page.locator('.spotlight__detail');

    await expectStillOnly(card);
    await page.keyboard.press('Tab');
    await expectLivePano(card);
  });

  test('/label/:id with no saved crop offers "Show imagery", and pressing it builds the pano', async ({page,
    context, consoleErrors}) => {
    const labelId = await liveLabel(page, context, {crop: false});
    await page.goto(`/label/${labelId}`);
    await waitForAppReady(page);
    const card = page.locator('.spotlight__detail');

    await expectStillOnly(card, {crop: false});
    const logged = page.waitForRequest((request) => request.method() === 'POST'
      && (request.postData() || '').includes(`action=ShowImagery_labelId=${labelId}`));
    // By keyboard, since a mouse on its way to the button has already been the input.
    await card.getByRole('button', {name: 'Show imagery'}).press('Enter');
    await expectLivePano(card);
    await logged;
    // The button took its focus with it; it is kept in the pano area, not dropped to the top of the page.
    await expect(card.locator('.label-detail__pano-wrap')).toBeFocused();
    expect(withoutMissingBackups(consoleErrors)).toEqual([]);
  });

  test('/labelMap?labelId= builds its map without waiting, and the pano on the first mouse move', async ({page,
    context}) => {
    const labelId = await liveLabel(page, context);
    await page.goto(`/labelMap?labelId=${labelId}`);
    await waitForAppReady(page);
    const card = page.locator('#label-modal');
    await expect(card).toBeVisible({timeout: 30_000});

    await expectStillOnly(card);
    // The page holds its map for a viewer that is being built; with none coming, it must not wait.
    await expect(page.locator('#labelmap-choropleth .maplibregl-canvas')).toBeVisible({timeout: 30_000});
    await expect(card.locator(BUILT_PANO)).toHaveCount(0);

    await page.mouse.move(40, 40);
    await expectLivePano(card);
  });

  // Both hosts: the popup closes as the key goes down, Gallery's card as it comes back up.
  for (const {path, cardSelector} of [
    {path: '/labelMap', cardSelector: '#label-modal'},
    {path: '/gallery', cardSelector: '.gallery-expanded-view'},
  ]) {
    test(`${path}?labelId= closed with Escape as the first input builds no pano`, async ({page, context}) => {
      const labelId = await liveLabel(page, context);
      await page.goto(`${path}?labelId=${labelId}`);
      await waitForAppReady(page);
      const card = page.locator(cardSelector);
      await expect(card).toBeVisible({timeout: 30_000});
      await expectStillOnly(card);

      // Held for a moment, as a finger holds it.
      await page.keyboard.press('Escape', {delay: 100});
      await expect(card).toBeHidden();
      // Long enough for a build the key press had started to show up.
      await page.evaluate(() => new Promise((resolve) => {
        setTimeout(resolve, 1000);
      }));
      await expect(page.locator(BUILT_PANO)).toHaveCount(0);
    });
  }

  test('/gallery?labelId= shows the crop until the first mouse move, then the pano', async ({page, context}) => {
    const labelId = await liveLabel(page, context);
    await page.goto(`/gallery?labelId=${labelId}`);
    await waitForAppReady(page);
    const card = page.locator('.gallery-expanded-view');

    await expectStillOnly(card);
    await page.mouse.move(40, 40);
    await expectLivePano(card);
  });
});
