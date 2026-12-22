/**
 * The label card's image adjustments (#6248): the Image pill over the imagery and the shadows, brightness and contrast
 * panel it opens, on each kind of host the card has: inline in Gallery, a modal dialog on the admin's view of a user's
 * dashboard, and the page itself on `/label/:id`. What needs a browser is here (layout, focus, the native dialog, a
 * reload); the rest is in test/js/labelDetailImageAdjustments.test.js.
 */
const {test, expect, serveAnyPano, serveLabelsAsLive, loadAndSettle, signInAsAdmin, liveLabel, labelerWithTwoLabels,
  requireData, waitForAppReady, firstGalleryLabelId, withoutMissingBackups} = require('./fixtures');
const AxeBuilder = require('@axe-core/playwright').default;
const {AXE_OPTIONS, formatViolations} = require('./a11y-allowlist');

const STORAGE_KEY = 'panoImageAdjustments';

/**
 * The parts of a card these tests use.
 * @param {import('@playwright/test').Locator} card - The label card.
 * @returns {Record<string, import('@playwright/test').Locator>}
 */
const partsOf = (card) => ({
  pill: card.locator('.label-detail__image-adjust'),
  hideLabel: card.locator('.label-detail__hide-label'),
  counter: card.locator('.label-detail__position'),
  imagery: card.locator('.label-detail__pano-wrap'),
  panel: card.locator('#pano-image-adjustments'),
  shadows: card.locator('[data-adjust="shadows"]'),
});

/**
 * Boxes of several elements, read in one go once the fonts are in and a frame has passed for the pill to be re-fitted.
 * @param {import('@playwright/test').Page} page - The page they are on.
 * @param {Record<string, import('@playwright/test').Locator>} locators - The elements, by name.
 * @returns {Promise<Record<string, {left: number, right: number, top: number, bottom: number}>>} By the same names.
 */
async function boxes(page, locators) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise((done) => {
      requestAnimationFrame(() => requestAnimationFrame(done));
    });
  });
  const entries = await Promise.all(Object.entries(locators).map(async ([name, locator]) => (
    [name, await locator.evaluate((el) => {
      const {left, right, top, bottom} = el.getBoundingClientRect();
      return {left, right, top, bottom};
    })])));
  return Object.fromEntries(entries);
}

/** @returns {boolean} Whether two boxes overlap by more than sub-pixel rounding. */
const intersect = (a, b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5
  && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5;

/**
 * Checks the open panel sits just below the pill, spanning it, whole and with nothing of the card painted over it.
 * @param {import('@playwright/test').Page} page - The page.
 * @param {Record<string, import('@playwright/test').Locator>} parts - The card's parts, the panel open.
 * @returns {Promise<{pill: Object, panel: Object}>} Their boxes.
 */
async function expectPanelUnderPill(page, {pill, panel}) {
  await expect(panel).toBeVisible();
  const at = await boxes(page, {pill, panel});
  const {width, height} = page.viewportSize();
  expect(at.panel.top - at.pill.bottom, 'the panel is not just below the pill').toBeCloseTo(6, 0);
  expect(at.panel.left).toBeLessThanOrEqual(at.pill.left + 0.5);
  expect(at.panel.right).toBeGreaterThanOrEqual(at.pill.right - 0.5);
  expect(at.panel.left).toBeGreaterThanOrEqual(0);
  expect(at.panel.right).toBeLessThanOrEqual(width);
  expect(at.panel.bottom).toBeLessThanOrEqual(height);
  // The paging arrows, the counter and the vote buttons all lie under it somewhere.
  const covered = await panel.evaluate((el) => {
    const {left, top, width: w, height: h} = el.getBoundingClientRect();
    const spots = [];
    for (let i = 1; i < 10; i++) {
      for (let j = 1; j < 10; j++) spots.push([left + w * i / 10, top + h * j / 10]);
    }
    return spots.filter(([x, y]) => !el.contains(document.elementFromPoint(x, y))).length;
  });
  expect(covered, 'something is painted over the panel').toBe(0);
  return at;
}

/**
 * The CSS filters in force on the visible imagery, and on everything from the label's marker up to the pano holder.
 * @param {import('@playwright/test').Locator} card - The label card.
 * @returns {Promise<{imagery: string[], marker: string[]}>}
 */
const filters = (card) => card.evaluate((root) => {
  const filterOf = (el) => getComputedStyle(el).filter;
  const imagery = ['pano-imagery', 'pano-pannellum-imagery', 'pano-fallback-image'].map((id) => (
    document.getElementById(id))).filter((el) => el.checkVisibility({checkVisibilityCSS: true}));
  const holder = root.querySelector('.label-detail__pano');
  const marker = [];
  const visibleMarker = [...holder.querySelectorAll('.label-marker')].find((el) => el.checkVisibility());
  for (let el = visibleMarker; el; el = el === holder ? null : el.parentElement) marker.push(filterOf(el));
  return {imagery: imagery.map(filterOf), marker};
});

test('Gallery\'s card adjusts its imagery and only that, from a panel just below the pill', async ({page, context,
  consoleErrors}) => {
  await page.setViewportSize({width: 1280, height: 720});
  await serveAnyPano(context);
  await context.addInitScript(() => sessionStorage.setItem('psLabelDetailPanHintShown', 'true'));
  const labelId = await firstGalleryLabelId(page, context);
  await page.locator('.gallery-card .image-holder').first().click();
  const card = page.locator('.gallery-expanded-view');
  await expect(card).toBeVisible();
  await expect(card.locator('.label-detail__pano-loading')).toBeHidden({timeout: 30_000});
  const {pill, hideLabel, imagery, panel, shadows} = partsOf(card);

  // Out of the way until the imagery is hovered, like the other controls.
  await page.mouse.move(5, 5);
  await expect(pill).toHaveCSS('opacity', '0');
  await imagery.hover();
  await expect(pill).toHaveCSS('opacity', '1');
  const row = await boxes(page, {pill, hideLabel});
  expect(row.pill.left).toBeGreaterThan(row.hideLabel.right);
  expect(row.pill.top).toBeCloseTo(row.hideLabel.top, 0);
  expect(row.pill.bottom).toBeCloseTo(row.hideLabel.bottom, 0);

  await pill.click();
  const open = await expectPanelUnderPill(page, {pill, panel});
  expect(open.panel.left).toBeCloseTo(open.pill.left, 0);
  // The pill stays with its panel when the pointer leaves the imagery; Hide Label doesn't.
  await page.mouse.move(5, 5);
  await expect(hideLabel).toHaveCSS('opacity', '0');
  await expect(pill).toHaveCSS('opacity', '1');

  // The arrows move the slider and never the card.
  await expect(shadows).toBeFocused();
  for (let i = 0; i < 5; i++) await page.keyboard.press('ArrowRight');
  await expect(shadows).toHaveValue('5');
  expect(new URL(page.url()).searchParams.get('labelId')).toBe(labelId);

  const {imagery: onImagery, marker} = await filters(card);
  expect(onImagery).toHaveLength(1);
  expect(onImagery[0]).toContain('ps-pano-tone-curve');
  expect(marker.length, 'no label marker is showing').toBeGreaterThan(1);
  expect(marker.every((filter) => filter === 'none'), `the marker is filtered: ${marker}`).toBe(true);

  const results = await new AxeBuilder({page}).include('.gallery-expanded-view').options(AXE_OPTIONS).analyze();
  expect(formatViolations(results.violations), 'Accessibility violations with the panel open').toEqual([]);

  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  await expect(card).toBeVisible();
  await expect(pill).toBeFocused();

  // Tabbing past the last control closes it, and lands beside the pill in the card.
  await pill.press('Enter');
  await panel.locator('[data-action="reset"]').focus();
  await page.keyboard.press('Tab');
  await expect(panel).toBeHidden();
  expect(await card.evaluate((el) => el.contains(document.activeElement))).toBe(true);

  // So does a click on the imagery it covers.
  await imagery.hover();
  await pill.click();
  const box = await imagery.boundingBox();
  await page.mouse.click(box.x + box.width - 80, box.y + 20);
  await expect(panel).toBeHidden();

  // The settings come back with the page. The pill says so, but only when it is wanted, like Hide Label.
  await page.mouse.move(5, 5);
  await page.reload();
  await waitForAppReady(page);
  await expect(card).toBeVisible({timeout: 30_000});
  await expect(card.locator('.label-detail__pano-loading')).toBeHidden({timeout: 30_000});
  expect((await filters(card)).imagery[0]).toContain('ps-pano-tone-curve');
  await expect(hideLabel).toHaveCSS('opacity', '0');
  await expect(pill).toHaveCSS('opacity', '0');
  await imagery.hover();
  await expect(pill).toHaveCSS('opacity', '1');
  await expect(pill).toHaveAccessibleName('Image (adjusted)');
  expect(await pill.evaluate((el) => getComputedStyle(el, '::after').width)).toBe('7px');
  expect(withoutMissingBackups(consoleErrors)).toEqual([]);
});

test('in the dashboard\'s dialog the pill finds room beside the counter, and Escape closes one thing at a time',
  async ({page, context, consoleErrors}) => {
    test.slow();
    await serveLabelsAsLive(context);
    await signInAsAdmin(context);
    const labeler = await labelerWithTwoLabels(context.request);
    requireData(labeler !== null, 'labeler with two mapped labels');
    const {username, labelIds} = labeler;
    const dialog = page.locator('#label-modal');
    const {pill, hideLabel, counter, imagery, panel, shadows} = partsOf(dialog);

    /** Opens the labeler's dashboard, and on it their first label, whose card shows "1 of N". */
    const openCard = async () => {
      await loadAndSettle(page, context, {path: `/admin/user/${encodeURIComponent(username)}`, mapbox: true});
      await page.evaluate(async (id) => (await window.udLabelPopupReady).showLabel(id), labelIds[0]);
      await expect(dialog).toBeVisible();
      await expect(counter).toBeVisible({timeout: 30_000});
    };
    /** Reads the row, checking what holds wherever the pill is: level with Hide Label, and clear of its neighbors. */
    const readRow = async () => {
      const row = await boxes(page, {pill, hideLabel, counter, imagery});
      expect(row.pill.top).toBeCloseTo(row.hideLabel.top, 0);
      expect(intersect(row.pill, row.hideLabel), 'the pill overlaps Hide Label').toBe(false);
      expect(intersect(row.pill, row.counter), 'the pill overlaps the counter').toBe(false);
      return row;
    };

    await openCard();
    const desktop = await readRow();
    expect(desktop.pill.right).toBeLessThan(desktop.counter.left);
    expect(desktop.pill.left - desktop.hideLabel.right).toBeCloseTo(6, 0);

    await page.setViewportSize({width: 390, height: 844});
    const phone = await readRow();
    expect(phone.pill.left).toBeGreaterThan(phone.counter.right);
    expect(phone.imagery.right - phone.pill.right).toBeCloseTo(10, 0);
    await imagery.hover();
    await pill.click();
    await expectPanelUnderPill(page, {pill, panel});
    await page.keyboard.press('Escape');

    await page.setViewportSize({width: 1280, height: 720});
    expect((await readRow()).pill.right, 'the pill stayed on the right').toBeLessThan(desktop.counter.left);

    await imagery.hover();
    await pill.click();
    const open = await expectPanelUnderPill(page, {pill, panel});
    expect(open.panel.left).toBeCloseTo(open.pill.left, 0);
    // The pill scrolls with the dialog, and the panel with the pill.
    await dialog.evaluate((el) => {
      const scroller = [el, ...el.querySelectorAll('*')].find((node) => node.scrollHeight > node.clientHeight + 30
        && /auto|scroll/.test(getComputedStyle(node).overflowY));
      scroller.scrollTop = 30;
    });
    const scrolled = await expectPanelUnderPill(page, {pill, panel});
    expect(open.pill.top - scrolled.pill.top).toBeCloseTo(30, 0);
    await expect(shadows).toBeFocused();
    await page.keyboard.press('ArrowRight');
    await expect(shadows).toHaveValue('1');
    await page.keyboard.press('Escape');
    await expect(panel).toBeHidden();
    await expect(dialog).toHaveAttribute('open');
    // Long enough for a close already under way to show.
    await page.waitForTimeout(400);
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();

    // German's Hide Label is about twice as long, so there is no room on the left at a width English has plenty at.
    await page.locator('#language-button').click();
    await page.locator('#nav-language-menu button', {hasText: 'Deutsch'}).click();
    await expect(page.locator('html')).toHaveAttribute('lang', 'de');
    await page.setViewportSize({width: 650, height: 900});
    await openCard();
    await expect(hideLabel).toHaveText('Beschriftung ausblenden');
    const german = await readRow();
    expect(german.pill.left).toBeGreaterThan(german.counter.right);
    expect(withoutMissingBackups(consoleErrors)).toEqual([]);
  });

test('a card with no counter keeps the pill beside Hide Label on a phone', async ({page, context}) => {
  const labelId = await liveLabel(page, context);
  await page.setViewportSize({width: 390, height: 844});
  await page.goto(`/label/${labelId}`);
  await waitForAppReady(page);
  const {pill, hideLabel, imagery, panel} = partsOf(page.locator('.spotlight__detail'));
  await expect(hideLabel).toHaveText('Hide Label');
  const row = await boxes(page, {pill, hideLabel});
  expect(row.pill.left - row.hideLabel.right).toBeCloseTo(6, 0);
  expect(row.pill.top).toBeCloseTo(row.hideLabel.top, 0);

  // Under the pill on a phone as well, though there is room above.
  await imagery.hover();
  await pill.click();
  await expectPanelUnderPill(page, {pill, panel});
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();

  // On a short phone the panel fits neither below the pill nor beside it. It must still not cover the pill, which
  // closes it.
  await page.setViewportSize({width: 320, height: 568});
  await imagery.hover();
  await pill.click();
  await expect(panel).toBeVisible();
  const open = await boxes(page, {pill, panel});
  expect(intersect(open.pill, open.panel), 'the panel covers its own pill').toBe(false);
  expect(open.panel.top).toBeGreaterThanOrEqual(0);
  expect(open.panel.bottom).toBeLessThanOrEqual(568);

  // Scrolling the page takes the pill through spots with too little room on either side, where the panel is cut short.
  await page.setViewportSize({width: 320, height: 480});
  let shortest = Infinity;
  for (let i = 0; i < 16; i++) {
    const at = await boxes(page, {pill, panel});
    expect(intersect(at.pill, at.panel), `the panel covers its pill at ${at.pill.top}`).toBe(false);
    if (at.panel.bottom - at.panel.top < shortest) {
      shortest = at.panel.bottom - at.panel.top;
      // What is cut off can be scrolled to, and stays put once it is.
      await panel.evaluate((el) => { el.scrollTop = el.scrollHeight; });
      const {reset, panel: cut} = await boxes(page, {reset: panel.locator('[data-action="reset"]'), panel});
      expect(reset.bottom).toBeLessThanOrEqual(cut.bottom);
      await page.evaluate(() => window.scrollBy({top: 1, behavior: 'instant'}));
      await boxes(page, {panel});
      if (cut.bottom - cut.top < 250) expect(await panel.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    }
    await page.evaluate(() => window.scrollBy({top: 10, behavior: 'instant'}));
  }
  expect(shortest, 'the panel was never cut short, so nothing was tested').toBeLessThan(250);
  expect(shortest, 'too short to use').toBeGreaterThan(150);
  await pill.click();
  await expect(panel).toBeHidden();
});

test('/label/:id adjusts the saved crop before any pano exists, and the panel never builds a second one', async ({page,
  context, consoleErrors}) => {
  const labelId = await liveLabel(page, context);
  await context.addInitScript((key) => {
    localStorage.setItem(key, JSON.stringify({v: 1, shadows: 0, brightness: 140, contrast: 100}));
  }, STORAGE_KEY);
  const restored = page.waitForRequest((request) => (request.postData() || '').includes(
    `LabelDetail_ImageAdjustmentsRestored_shadows=0_brightness=140_contrast=100_labelId=${labelId}`));
  await page.goto(`/label/${labelId}`);
  await waitForAppReady(page);
  const card = page.locator('.spotlight__detail');
  const {pill, imagery, panel, shadows} = partsOf(card);
  const built = () => page.evaluate(() => window.google?.maps?.__stub?.panoramasBuilt ?? 0);

  await expect(card.locator('#pano-fallback-image')).toBeVisible();
  await restored;
  expect((await filters(card)).imagery).toEqual(['brightness(1.4)']);
  expect(await built(), 'a panorama was built before anyone acted').toBe(0);

  // Reaching for the pill is the first thing this person does, so it brings the live pano, as any input would (#6161).
  await imagery.hover();
  await pill.click();
  await expect(panel).toBeVisible();
  await expect(card.locator('#pano-fallback-container')).toBeHidden({timeout: 30_000});
  await expect(card.locator('.label-detail__pano-loading')).toBeHidden();
  expect(await built()).toBe(1);
  expect((await filters(card)).imagery).toEqual(['brightness(1.4)']);

  await shadows.press('ArrowRight');
  await panel.locator('[data-action="reset"]').click();
  await expect(shadows).toHaveValue('0');
  expect((await filters(card)).imagery).toEqual(['none']);
  await panel.locator('[data-action="close"]').click();
  await expect(panel).toBeHidden();
  expect(await built(), 'using the panel built another panorama').toBe(1);
  expect(withoutMissingBackups(consoleErrors)).toEqual([]);
});
