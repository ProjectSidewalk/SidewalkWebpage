/**
 * Explore's label cards (#6125): the tag menu and the label-type ribbon show a card, drawn by the shared module from
 * `/v3/api/labelCards`, as their hover. Unit specs pin the parts (labelCardHtml, LabelCardStore, psTooltip's interactive
 * mode, ContextMenu, RibbonMenu); this is the one place a real browser loads the card's images, moves the pointer onto
 * it, and runs axe over it, all on the tutorial pano, which runs on the Maps stub and bills nothing (#5129).
 */
const AxeBuilder = require('@axe-core/playwright').default;
const {test, expect, placeTutorialCurbRamp} = require('./fixtures');

test.use({account: 'anonymous'});

// The tutorial asks for this tag (points into traffic), which has a card.
const TUTORIAL_TAG = '#context-menu-tag-section .context-menu-tag[data-tag-id="2"]';
const CARD = '#ps-tooltip.ps-tooltip--visible .ps-label-card';

/**
 * Places the tutorial's curb ramp and rates it, which is the step that turns its tags on.
 * @param {import('@playwright/test').Page} page
 * @param {import('@playwright/test').BrowserContext} context
 */
async function openTutorialTags(page, context) {
  const {placed} = await placeTutorialCurbRamp(page, context);
  // Awaited so a test never ends with the label's save still pending, which Playwright reports as an error.
  await placed;
  await page.locator('label[for="explore-severity-radio-2"]').click();
  await expect(page.locator(TUTORIAL_TAG)).toBeEnabled();
}

/**
 * @param {import('@playwright/test').Page} page
 * @returns {Promise<boolean>} Whether every image the open card shows has actually loaded.
 */
function cardImagesLoaded(page) {
  return page.locator(`${CARD} img`).evaluateAll((imgs) => {
    const shown = imgs.filter((img) => img.checkVisibility({visibilityProperty: true}));
    return shown.length > 0 && shown.every((img) => img.complete && img.naturalWidth > 0);
  });
}

test('a tag\'s card opens on hover, holds the pointer, and Escape closes it but not the menu', async ({page, context,
  consoleErrors}) => {
  await openTutorialTags(page, context);
  const tag = page.locator(TUTORIAL_TAG);
  await tag.hover();

  const card = page.locator(CARD);
  await expect(card).toBeVisible();
  await expect(card.locator('.ps-label-card__drawing img')).toHaveCount(1);
  await expect(card.locator('.ps-label-card__photos img:visible')).toHaveCount(2);
  await expect.poll(() => cardImagesLoaded(page), 'the drawing and two photos load').toBe(true);
  await expect(card.locator('.ps-label-card__key kbd')).not.toBeEmpty();
  // The photos' credit is one small line at the foot, linking to the card's section of the Photo Credits page (#6148).
  const credits = card.locator('.ps-label-card__foot .ps-label-card__credit a');
  await expect(credits).toHaveCount(1);
  await expect(credits).toHaveAttribute('href', /^\/labelingGuide\/photoCredits#CurbRamp-tag-/);

  // Onto the card, crossing the gap between them: it must stay (WCAG 1.4.13).
  const box = await card.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, {steps: 8});
  await page.waitForTimeout(600);
  await expect(card).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(card).toBeHidden();
  await expect(page.locator('#context-menu-holder')).toBeVisible();
  // The second Escape is the menu's again.
  await page.keyboard.press('Escape');
  await expect(page.locator('#context-menu-holder')).toBeHidden();
  expect(consoleErrors).toEqual([]);
});

test('closing "More" under a resting pointer leaves the card open, and moving off it still closes it', async ({page,
  context}) => {
  await openTutorialTags(page, context);
  await page.locator(TUTORIAL_TAG).hover();
  const card = page.locator(CARD);
  const more = card.locator('.ps-label-card__more');
  const settled = () => page.waitForTimeout(800); // The animation, then the 200 ms a card waits before closing.
  await more.locator('summary').click();
  await settled();
  await expect(more).toHaveAttribute('open', '');

  // The card narrows from both sides, out from under a pointer at the start of the row.
  const row = await more.locator('summary').boundingBox();
  await page.mouse.click(row.x + 3, row.y + row.height / 2);
  await settled();
  await expect(card).toBeVisible();
  await expect(more).not.toHaveAttribute('open');

  await page.mouse.move(5, 400, {steps: 5});
  await expect(card).toBeHidden();
});

test('keyboard focus on a tag opens its card at once, and the open card passes axe', async ({page, context,
  consoleErrors}) => {
  await openTutorialTags(page, context);
  await page.locator(TUTORIAL_TAG).focus();
  const card = page.locator(CARD);
  await expect(card).toBeVisible();
  await expect.poll(() => cardImagesLoaded(page)).toBe(true);
  // Described by the card's headline and rule, so a screen reader hears what the tag means.
  const described = await page.locator(TUTORIAL_TAG).getAttribute('aria-describedby');
  expect(described).toMatch(/ps-tooltip-desc/);

  const results = await new AxeBuilder({page}).include('#ps-tooltip')
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  expect(results.violations).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test('a ribbon button shows its label type\'s compact card, only once the pointer rests on it (#6148)', async ({
  page, context, consoleErrors}) => {
  await openTutorialTags(page, context);
  await page.keyboard.press('Escape');
  await page.locator('#mode-switch-button-curb-ramp').hover();
  const card = page.locator(CARD);
  // Crossing the ribbon on the way to a click opens nothing: the card waits out a longer rest than other tooltips.
  await page.waitForTimeout(300);
  await expect(card).toHaveCount(0);
  await expect(card).toBeVisible();
  await expect(card).toHaveClass(/ps-label-card--compact/);
  await expect(card.locator('.ps-label-card__title')).toHaveText('Curb Ramp');
  await expect.poll(() => card.locator('.ps-label-card__drawing img')
    .evaluate((img) => img.complete && img.naturalWidth > 0)).toBe(true);

  // Its third photo and rule wait for "More", which opens the full-width card.
  const narrow = (await card.boundingBox()).width;
  await expect(card.locator('.ps-label-card__photos img:visible')).toHaveCount(2);
  await expect(card.locator('.ps-label-card__rule')).toBeHidden();
  await card.locator('.ps-label-card__more summary').click();
  await expect(card.locator('.ps-label-card__photos img:visible')).toHaveCount(3);
  await expect(card.locator('.ps-label-card__rule')).toBeVisible();
  await expect.poll(() => cardImagesLoaded(page), 'the photos load once shown').toBe(true);
  await expect.poll(async () => (await card.boundingBox()).width, 'the card widens').toBeGreaterThan(narrow * 1.4);
  await expect(card.locator('.ps-label-card__credit a')).toHaveAttribute('href',
    '/labelingGuide/photoCredits#CurbRamp-type');

  const results = await new AxeBuilder({page}).include('#ps-tooltip')
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  expect(results.violations).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test('using a ribbon button closes its card, so the next click reaches the pano (provisional, #6148)', async ({page,
  context, consoleErrors}) => {
  // placeTutorialCurbRamp fails unless that click lands on the pano and the tutorial accepts it.
  const {placed} = await placeTutorialCurbRamp(page, context, {readCardFirst: true});
  await placed;
  await expect(page.locator(CARD)).toBeHidden();
  expect(consoleErrors).toEqual([]);
});

test.describe('in Spanish', () => {
  // The browser's language, since the language cookie's name differs per environment.
  test.use({locale: 'es-ES'});

  test('a page in a language the cards aren\'t written in keeps the screenshot hover and never fetches cards', async ({
    page, context, consoleErrors}) => {
    const cardRequests = [];
    page.on('request', (r) => {
      if (new URL(r.url()).pathname === '/v3/api/labelCards') cardRequests.push(r.url());
    });
    await openTutorialTags(page, context);
    await page.locator(TUTORIAL_TAG).hover();

    await expect(page.locator('#ps-tooltip.ps-tooltip--visible img.context-menu-tooltip__img--tag')).toBeVisible();
    await expect(page.locator('#ps-tooltip .ps-label-card')).toHaveCount(0);
    expect(cardRequests).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });
});
