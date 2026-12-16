/** Explore's and Validate's opening screens, and Explore's ribbon, worked from the keyboard alone (#4233). */
const {test, expect, stubMapbox, serveAnyPano, waitForAppReady, loadValidate} = require('./fixtures');

test('/validate\'s examples are paged with Enter and Space, and the arrow keeps focus at the end', async ({page,
  context}) => {
  await serveAnyPano(context);
  const onMission = await loadValidate(page, '/validate');
  test.skip(!onMission, 'Validate settled on the no-mission modal, so no mission opened');
  const previous = page.getByRole('button', {name: 'Previous example'});
  const next = page.getByRole('button', {name: 'Next example'});
  const title = page.locator('.label-type-title');
  const firstTitle = await title.textContent();

  await page.locator('.mission-start-tutorial-overlay').evaluate((el) => {
    el.tabIndex = -1;
    el.focus();
  });
  await page.keyboard.press('Tab');
  await expect(previous).toBeFocused();
  await expect(previous).toBeDisabled();
  await page.keyboard.press('Tab');
  await expect(page.locator('.mission-start-tutorial-done-btn')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(next).toBeFocused();

  await page.keyboard.press('Enter');
  await expect(title).not.toHaveText(firstTitle);
  const slides = await page.locator('.mst-carousel-location-indicator').count();
  for (let i = 2; i < slides; i++) await page.keyboard.press('Space');
  await expect(page.locator('.mst-carousel-location-indicator').last()).toHaveClass(/current-location/);
  await expect(next).toBeDisabled();
  await expect(next).toBeFocused();

  await previous.focus();
  await page.keyboard.press('Space');
  await expect(next).toBeEnabled();
});

/**
 * Opens Explore as a new user and skips the tutorial, which leads to the first mission's opening screen.
 * @param {import('@playwright/test').Page} page
 * @param {import('@playwright/test').BrowserContext} context
 */
async function openFirstMission(page, context) {
  await stubMapbox(context);
  await page.goto('/explore');
  await waitForAppReady(page);
  await page.locator('#tutorial-intro-skip').click();
}

test('/explore\'s opening screen switches label type with the keyboard, and the tab keeps focus', async ({page,
  context}) => {
  await openFirstMission(page, context);
  const pressed = page.locator('.explore-mission-start-tab[aria-pressed="true"]');
  await expect(pressed).toHaveCount(1);

  // Two in a row, since the screen opens on a label type picked at random.
  await page.locator('.explore-mission-start-tab').first().focus();
  for (const name of ['Curb Ramp', 'Missing Curb Ramp']) {
    await page.keyboard.press('Enter');
    await expect(pressed).toHaveCount(1);
    await expect(pressed).toHaveAccessibleName(name);
    await expect(pressed).toBeFocused();
    await expect(page.locator('.label-type-title')).toHaveText(name);
    await page.keyboard.press('Tab');
  }
});

test('/explore\'s ribbon arms label types with the keyboard, the Other menu\'s too', async ({page, context}) => {
  await openFirstMission(page, context);
  await page.locator('.mission-start-tutorial-done-btn').click();
  const startPopUp = page.locator('#pop-up-message-button-holder button');
  if (await startPopUp.isVisible()) await startPopUp.click();

  const curbRamp = page.getByRole('button', {name: 'Curb Ramp', exact: true});
  await page.locator('#mode-switch-button-walk').focus();
  await page.keyboard.press('Tab');
  await expect(curbRamp).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(curbRamp).toHaveAttribute('aria-pressed', 'true');

  const other = page.locator('#mode-switch-button-other');
  const occlusion = page.locator('.ribbon-menu-other-subcategory[val="Occlusion"]');
  await expect(occlusion).toBeHidden();
  await page.getByRole('button', {name: 'Pedestrian Signal'}).focus();
  await page.keyboard.press('Tab');
  await expect(other).toBeFocused();
  await expect(other).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('Tab');
  await expect(occlusion).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(occlusion).toBeHidden();
  await expect(other).toBeFocused();
  await expect(occlusion).toHaveAttribute('aria-pressed', 'true');
  await expect(curbRamp).toHaveAttribute('aria-pressed', 'false');
});

test('/explore\'s finished-neighborhood screen is left with the keyboard', async ({page}) => {
  // Any real database has a street to hand out. Only the first answer is faked, so OK leads to a working page.
  await page.route('**/explore/session*', (route) => route.fulfill({json: {task: null}}), {times: 1});
  await page.goto('/explore?regionId=1');
  await waitForAppReady(page);
  const ok = page.getByRole('link', {name: 'OK', exact: true});
  await expect(ok).toBeVisible();

  await page.locator('main').evaluate((el) => {
    el.tabIndex = -1;
    el.focus();
  });
  await page.keyboard.press('Tab');
  await expect(ok).toBeFocused();
  await Promise.all([page.waitForURL((url) => url.pathname === '/explore' && url.search === ''),
    page.keyboard.press('Enter')]);
});
