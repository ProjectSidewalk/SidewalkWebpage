/**
 * The navbar's language menu (#6163): each language is a button posting a form, so a crawler has no link to follow.
 */
const {test, expect, STORAGE_STATE} = require('./fixtures');

test('picking a language reloads the same page in it, and the menu holds no links', async ({page}) => {
  await page.goto('/terms?from=menu');
  await expect(page.locator('#nav-language-menu a')).toHaveCount(0);

  await page.locator('#language-button').click();
  await page.locator('#nav-language-menu button', {hasText: 'Español'}).click();

  await expect(page).toHaveURL(/\/terms\?from=menu$/);
  await expect(page.locator('html')).toHaveAttribute('lang', 'es');
  await expect(page.locator('#language-button')).toContainText('Español');
});

test('the language menu works from the keyboard', async ({page}) => {
  await page.goto('/terms');
  await page.locator('#language-button').focus();
  await page.keyboard.press('Enter');
  const first = page.locator('#nav-language-menu button').first();
  await expect(first).toBeFocused();
  const picked = await first.getAttribute('value');

  await page.keyboard.press('Enter');

  await expect(page.locator('html')).toHaveAttribute('lang', picked);
});

test.describe('with unsaved settings', () => {
  test.use({storageState: STORAGE_STATE});

  test('picking a language asks about the edits first, and staying keeps them', async ({page}) => {
    await page.goto('/dashboard/settings');
    await page.locator('#set-username').fill('not-saved-yet');

    await page.locator('#language-button').click();
    await page.locator('#nav-language-menu button').first().click();

    // The app's own dialog, which offers a save; the browser's "Leave site?" prompt can't.
    const dialog = page.locator('dialog.ps-confirm');
    await expect(dialog.getByRole('button', {name: 'Save and leave'})).toBeVisible();
    await dialog.getByRole('button', {name: 'Cancel'}).click();

    await expect(page).toHaveURL(/\/dashboard\/settings$/);
    await expect(page.locator('#set-username')).toHaveValue('not-saved-yet');
  });
});
