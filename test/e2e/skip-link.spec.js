/**
 * The navbar's "Skip to content" link (#4236), on one page per kind of layout: an ordinary page, the landing page
 * (whose hero runs under the navbar), a page with a sidebar before its content, a full-window map, and the two tools,
 * whose opening screens cover their <main>.
 */
const {test, expect, stubMapbox, serveAnyPano, waitForAppReady, loadValidate} = require('./fixtures');

test.use({account: 'anonymous'});

/**
 * @param {import('@playwright/test').Page} page - A loaded page with a navbar.
 */
async function skipToContent(page) {
  const link = page.locator('#navbar-skip-link');
  // The last control before the navbar. Prod has no test-server banner.
  await page.locator('.test-server-banner-close').focus();
  await page.keyboard.press('Tab');
  await expect(link).toBeFocused();
  await expect(link).toBeInViewport({ratio: 1});
  expect(await link.evaluate((el) => {
    const {left, top, width, height} = el.getBoundingClientRect();
    return document.elementFromPoint(left + width / 2, top + height / 2) === el;
  }), 'the link is on top').toBe(true);
  await page.keyboard.press('Enter');
}

/**
 * Asserts that `content` took focus and holds whatever Tab reaches next.
 * @param {import('@playwright/test').Page} page
 * @param {string} content - Selector of the element the link should lead to.
 */
async function expectLandedIn(page, content) {
  await expect(page.locator(content)).toBeFocused();
  expect(new URL(page.url()).hash, 'the URL is left alone').toBe('');
  await page.keyboard.press('Tab');
  expect(await page.evaluate((selector) => document.activeElement.closest(selector) !== null, content),
    'the next Tab stays in the content').toBe(true);
}

for (const path of ['/terms', '/', '/labelingGuide', '/labelMap']) {
  test(`${path} skips from the navbar to its content`, async ({page, context}) => {
    await stubMapbox(context);
    await page.goto(path);
    await waitForAppReady(page);
    await skipToContent(page);
    await expectLandedIn(page, 'main');
  });
}

test('/explore skips to the tutorial\'s intro while that covers the tool', async ({page, context}) => {
  await stubMapbox(context);
  await page.goto('/explore');
  await waitForAppReady(page);
  await expect(page.locator('#tutorial-intro')).toBeVisible();
  await skipToContent(page);
  await expectLandedIn(page, '#tutorial-intro');
});

test('/validate skips to the mission\'s opening screen, then to the tool once that closes', async ({page, context}) => {
  await serveAnyPano(context);
  const onMission = await loadValidate(page, '/validate');
  test.skip(!onMission, 'Validate settled on the no-mission modal, so no mission opened');
  await skipToContent(page);
  await expectLandedIn(page, '.mission-start-tutorial-overlay');

  await page.locator('.mission-start-tutorial-done-btn').click();
  await expect(page.locator('.mission-start-tutorial-overlay')).toBeHidden();
  await skipToContent(page);
  await expectLandedIn(page, 'main');
});

test('/validate skips to the "no missions left" screen when the page opens on it', async ({page}) => {
  await page.route('**/validationTask/mission*', (route) => route.fulfill({json: {has_mission_available: false}}));
  await page.goto('/validate');
  await waitForAppReady(page);
  await expect(page.locator('#modal-mission-foreground')).toBeVisible();
  await skipToContent(page);
  await expectLandedIn(page, '#modal-mission-holder');
});
