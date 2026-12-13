/**
 * The filter sidebar's folding sections, its severity "Only" band and its height (#6150), on both of its hosts: the
 * map panel (/labelMap) and Gallery's column.
 *
 * What only a browser can say: that a fold survives a reload and reaches the other host (the preference lives in
 * localStorage, which is per origin), that a heading works from the keyboard, where a pointer lands inside a
 * severity cell once "Only" has taken the caption's place, and how tall the panel's controls come out.
 */
const {test, expect, loadAndSettle} = require('./fixtures');
const {PAGES} = require('./pages');

const LABEL_MAP = PAGES.find((p) => p.path === '/labelMap');
const GALLERY = PAGES.find((p) => p.path === '/gallery');

/** The sections the map panel folds, by the name their controls carry. */
const MAP_SECTIONS = ['severity', 'label-type', 'label-validations', 'streets'];

/**
 * @param {import('@playwright/test').Page} page
 * @param {string} section - A section name.
 * @returns {{toggle: import('@playwright/test').Locator, body: import('@playwright/test').Locator,
 *   action: import('@playwright/test').Locator, summary: import('@playwright/test').Locator}} The section's heading
 *   button, what it folds, its "Deselect all" action, and the words saying how much of it is selected.
 */
function sectionParts(page, section) {
  const toggle = page.locator(`.filter-sidebar__section-toggle[data-section="${section}"]`);
  return {
    toggle,
    body: page.locator(`#filter-sidebar-${section}-body`),
    action: page.locator(`.filter-sidebar__deselect-all[data-section="${section}"]`),
    summary: toggle.locator('.filter-sidebar__section-summary'),
  };
}

/**
 * Waits for the map panel to take input: its rows render disabled, and it ignores the pointer, until the label feed
 * has landed and the page has built the panel's controller.
 * @param {import('@playwright/test').Page} page
 */
async function panelReady(page) {
  await expect(page.locator('#filter-sidebar input[data-filter-type="label-type"]').first()).toBeEnabled();
  await expect(page.locator('#filter-sidebar')).not.toHaveClass(/filter-sidebar--loading/);
}

/**
 * Loads the Label Map and waits for its panel to take input.
 * @param {import('@playwright/test').Page} page
 * @param {import('@playwright/test').BrowserContext} context
 */
async function loadLabelMap(page, context) {
  await loadAndSettle(page, context, LABEL_MAP);
  await panelReady(page);
}

test.describe('folding sections', () => {
  test('/labelMap opens every section under a heading that is a button naming what it folds', async ({
    page, context, consoleErrors,
  }) => {
    await loadLabelMap(page, context);

    for (const section of MAP_SECTIONS) {
      const {toggle, body, action} = sectionParts(page, section);
      // A real button inside the heading: the heading keeps its place in the page's outline.
      await expect(page.locator('.filter-sidebar__heading').filter({has: toggle})).toHaveCount(1);
      await expect(toggle).toHaveAttribute('aria-expanded', 'true');
      await expect(toggle).toHaveAttribute('aria-controls', `filter-sidebar-${section}-body`);
      await expect(body).toBeVisible();
      await expect(action).toBeVisible();
      // WCAG 2.5.8: the heading is a pointer target now.
      expect((await toggle.boundingBox()).height).toBeGreaterThanOrEqual(24);
    }
    expect(consoleErrors).toEqual([]);
  });

  test('/labelMap folds and unfolds a section from the keyboard, focus staying on its heading', async ({
    page, context,
  }) => {
    await loadLabelMap(page, context);
    const {toggle, body, action} = sectionParts(page, 'label-type');

    await toggle.focus();
    await page.keyboard.press('Enter');
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(body).toBeHidden();
    await expect(action).toBeHidden();
    await expect(toggle).toBeFocused();

    await page.keyboard.press('Space');
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(body).toBeVisible();
    await expect(action).toBeVisible();
    await expect(toggle).toBeFocused();
  });

  test('/labelMap says beside a folded heading how much of the section is selected', async ({page, context}) => {
    await loadLabelMap(page, context);
    const {toggle, summary} = sectionParts(page, 'label-type');
    const total = await page.locator('#filter-sidebar input[data-filter-type="label-type"]').count();

    // Everything selected filters nothing, so a folded heading has nothing to add.
    await toggle.click();
    await expect(summary).toBeHidden();
    await toggle.click();

    // Open, the rows say it themselves; folded, the heading has to.
    await page.locator('#filter-sidebar label[for="Obstacle-checkbox"]').click();
    await expect(summary).toBeHidden();
    await toggle.click();
    await expect(summary).toBeVisible();
    await expect(summary).toHaveText(`${total - 1} of ${total}`);
  });

  test('a fold survives a reload and reaches Gallery, and unfolding there reaches the map', async ({
    page, context,
  }) => {
    await loadLabelMap(page, context);
    await sectionParts(page, 'label-validations').toggle.click();
    await expect(sectionParts(page, 'label-validations').body).toBeHidden();

    // Folded as the panel appears: a section never folds under the reader's eyes. The streets feed is held back so
    // the check runs while the panel is still waiting on its data, before the controller that binds the headings
    // exists; without the hold the assertion would simply outwait it.
    let releaseStreets;
    const streetsHeld = new Promise((resolve) => { releaseStreets = resolve; });
    await page.route('**/contribution/streets/all**', async (route) => {
      await streetsHeld;
      await route.fallback();
    });
    await page.reload();
    const sidebar = page.locator('#filter-sidebar');
    await expect(sidebar).toBeVisible();
    await expect(sectionParts(page, 'label-validations').body).toBeHidden();
    await expect(sidebar).toHaveClass(/filter-sidebar--loading/);
    releaseStreets();
    await panelReady(page);
    await expect(sectionParts(page, 'label-validations').toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(sectionParts(page, 'label-validations').body).toBeHidden();
    // The others are untouched, and the fold is no part of the page's address.
    await expect(sectionParts(page, 'label-type').body).toBeVisible();
    expect(page.url()).not.toMatch(/fold|collapse|section/i);

    await loadAndSettle(page, context, GALLERY);
    const gallery = sectionParts(page, 'label-validations');
    await expect(gallery.toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(gallery.body).toBeHidden();
    await gallery.toggle.click();
    await expect(gallery.body).toBeVisible();

    await loadLabelMap(page, context);
    await expect(sectionParts(page, 'label-validations').body).toBeVisible();
  });
});

test.describe('the severity "Only" band', () => {
  test('/labelMap puts "Only" over the caption on hover, and the face stays the face', async ({page, context}) => {
    await loadLabelMap(page, context);
    const cell = page.locator('#filter-sidebar .filter-sidebar__severity-cell').nth(2);
    const face = cell.locator('.severity-button');
    const caption = cell.locator('.severity-button__label');
    const only = cell.locator('.filter-sidebar__only');
    const pressed = page.locator('#filter-sidebar .severity-button[aria-pressed="true"]');
    await expect(pressed).toHaveCount(4);

    const sectionHeight = () => page.locator('[data-filter-section="severity"]').evaluate((el) => el.offsetHeight);
    const restingHeight = await sectionHeight();

    await face.hover({position: {x: 10, y: 10}});
    await expect(only).toBeVisible();
    await expect(caption).toBeHidden();
    // "Only" takes the caption's place rather than a line of its own, so nothing below it moves.
    expect(await sectionHeight()).toBe(restingHeight);

    // The two targets split the cell with no shared pixel, each at least 24px tall (WCAG 2.5.8): the caption's band
    // is "Only", and everything over it, the cell's center included, is the face.
    const faceBox = await face.boundingBox();
    const onlyBox = await only.boundingBox();
    expect(onlyBox.height).toBeGreaterThanOrEqual(24);
    expect(onlyBox.y - faceBox.y).toBeGreaterThanOrEqual(24);
    expect(onlyBox.y).toBeGreaterThan(faceBox.y + faceBox.height / 2);

    // A click on the cell's center, where Playwright and most hands aim, toggles the face.
    await face.click();
    await expect(face).toHaveAttribute('aria-pressed', 'false');
    await expect(pressed).toHaveCount(3);

    // A click on the band is "Only".
    await face.hover({position: {x: 10, y: 10}});
    await only.click();
    await expect(pressed).toHaveCount(1);
    await expect(face).toHaveAttribute('aria-pressed', 'true');
  });

  test('/labelMap keeps a face\'s caption while the face holds keyboard focus', async ({page, context}) => {
    await loadLabelMap(page, context);
    const cell = page.locator('#filter-sidebar .filter-sidebar__severity-cell').first();
    const caption = cell.locator('.severity-button__label');
    const only = cell.locator('.filter-sidebar__only');

    // Tab from the section's action lands on the first face, with the pointer nowhere near the cell.
    await page.mouse.move(700, 400);
    await page.locator('.filter-sidebar__deselect-all[data-section="severity"]').focus();
    await page.keyboard.press('Tab');
    await expect(cell.locator('.severity-button')).toBeFocused();
    // The caption is the visible half of the face's name, so "Only" must not replace it here (WCAG 2.5.3).
    await expect(caption).toBeVisible();

    // "Only" is the next stop, and shows in the caption's place once it is the thing in focus.
    await page.keyboard.press('Tab');
    await expect(only).toBeFocused();
    await expect(only).toBeVisible();
    await expect(caption).toBeHidden();
  });
});

test.describe('the panel\'s height', () => {
  // Shorter than the panel's controls, so the panel scrolls and its scrollHeight is their height, not the window's.
  test.use({viewport: {width: 1366, height: 600}});

  test('/labelMap keeps its controls inside the height budget #6150 set', async ({page, context}) => {
    await loadLabelMap(page, context);
    // Tool header, search, and the four sections with every drawer closed came to 948px before #6150. Its trims took
    // that to 798px, and its Labels | Progress switch and the streets' "zoom in" line put 70px back: 868px. The budget
    // leaves a row of slack; a change that needs more should fold or trim something first.
    const contentHeight = await page.locator('#filter-sidebar').evaluate((sidebar) => sidebar.scrollHeight);
    expect(contentHeight).toBeLessThanOrEqual(896);
  });
});
