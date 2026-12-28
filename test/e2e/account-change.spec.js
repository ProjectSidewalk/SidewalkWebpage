/**
 * An Explore or Validate page left open while the browser changes accounts (a sign-in or sign-out in another tab) still
 * names the earlier account's mission in its saves. The server refuses them, and the page must reload under the new
 * account. ExploreSubmissionSpec and ValidateSubmissionSpec cover the refusal; this covers the page recovering.
 */
const {request} = require('@playwright/test');
const {test, expect, stubMapbox, serveAnyPano, loadValidate, waitForAppReady} = require('./fixtures');

test.use({account: 'anonymous'});

test('an Explore page whose account changed under it reloads and saves under the new one', async ({page, context,
  baseURL}) => {
  await stubMapbox(context);
  const refusals = await recordRefusals(context, '/task');
  await page.goto('/explore');
  await openTutorialForLabeling(page);
  await changeAccount(context, baseURL);

  // The page still holds the first guest's mission, so the save is refused and the page starts over.
  await page.evaluate(() => { window.loadedBeforeAccountChange = true; });
  await clickPano(page);
  await page.waitForFunction(() => !window.loadedBeforeAccountChange);
  expect(refusals[0]).toContain('aren\'t yours');

  await openTutorialForLabeling(page);
  const saved = nextSave(page, '/task');
  await clickPano(page);
  expect((await saved).status()).toBe(200);
});

test('a Validate page whose account changed under it reloads and saves under the new one', async ({page, context,
  baseURL}) => {
  await serveAnyPano(context);
  const refusals = await recordRefusals(context, '/validationTask');
  const onMission = await loadValidate(page, '/validate');
  test.skip(!onMission, '/validate settled on the no-mission modal, so there is no mission to save for');
  await changeAccount(context, baseURL);

  await page.evaluate(() => { window.loadedBeforeAccountChange = true; });
  await sendToBackground(page);
  await page.waitForFunction(() => !window.loadedBeforeAccountChange);
  expect(refusals[0]).toContain('aren\'t yours');

  await waitForAppReady(page);
  await page.waitForFunction(() => window.svv?.labelContainer?.getCurrentLabel());
  const saved = nextSave(page, '/validationTask');
  await sendToBackground(page);
  expect((await saved).status()).toBe(200);
});

/**
 * Collects the messages of the saves the server refuses. Read on the way through: the page reloads on a refusal, and
 * a response's body is gone once its page has moved on.
 * @param {import('@playwright/test').BrowserContext} context - The page's context.
 * @param {string} path - The page's save endpoint.
 * @returns {Promise<string[]>} Filled in as refusals arrive.
 */
async function recordRefusals(context, path) {
  const refusals = [];
  await context.route((url) => url.pathname === path, async (route) => {
    try {
      const response = await route.fetch();
      if (response.status() === 403) refusals.push((await response.json()).message);
      await route.fulfill({response});
    } catch {
      // The page left while its last save was in flight.
    }
  });
  return refusals;
}

/**
 * Swaps the browser's sign-in cookie for a second guest's. The rest of the session, CSRF token included, stays as it
 * would in a real tab.
 * @param {import('@playwright/test').BrowserContext} context - The page's context.
 * @param {string} baseURL - The app under test.
 */
async function changeAccount(context, baseURL) {
  const otherGuest = await request.newContext({baseURL});
  const signedUp = await otherGuest.post('/anonSignUp', {headers: {'X-Requested-With': 'XMLHttpRequest'}});
  expect(signedUp.ok(), `POST /anonSignUp responded ${signedUp.status()}`).toBe(true);
  const {cookies} = await otherGuest.storageState();
  const signInCookies = cookies.filter((cookie) => /authenticator$/.test(cookie.name));
  expect(signInCookies).toHaveLength(1);
  await context.addCookies(signInCookies);
  await otherGuest.dispose();
}

/**
 * @param {import('@playwright/test').Page} page - The page about to save.
 * @param {string} path - Its save endpoint.
 * @returns {Promise<import('@playwright/test').Response>} The answer to its next save.
 */
function nextSave(page, path) {
  return page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === path);
}

/**
 * Clicks through the tutorial's intro to the step that asks for a curb ramp label.
 * @param {import('@playwright/test').Page} page - A page on, or loading, the Explore tutorial.
 */
async function openTutorialForLabeling(page) {
  await waitForAppReady(page);
  await page.locator('#page-loading').waitFor({state: 'hidden'});
  const intro = page.locator('#tutorial-intro-next-btn');
  await intro.waitFor();
  for (let i = 0; i < 10 && await intro.isVisible(); i++) await intro.click();
  await expect(intro).toBeHidden();
  await page.locator('#onboarding-ok-button').click();
  await page.locator('#mode-switch-button-curb-ramp').click();
}

/**
 * Clicks the middle of the pano. Every click in labeling mode sends a save, wherever the tutorial wanted the label.
 * @param {import('@playwright/test').Page} page - A page in labeling mode.
 */
async function clickPano(page) {
  const drawingLayer = page.locator('#label-drawing-layer');
  await expect(drawingLayer).toBeVisible();
  const layer = await drawingLayer.boundingBox();
  await page.mouse.click(layer.x + layer.width / 2, layer.y + layer.height / 2);
}

/**
 * Tells a Validate page its tab went to the background, as switching tabs does. It saves what it holds when that
 * happens, and no vote is cast, so no label other specs read is touched.
 * @param {import('@playwright/test').Page} page - A Validate page on a mission.
 */
async function sendToBackground(page) {
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', {value: 'hidden', configurable: true});
    document.dispatchEvent(new Event('visibilitychange'));
  });
}
