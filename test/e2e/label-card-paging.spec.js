/**
 * Paging Gallery's open card back to the first label switches off Prev, which must keep focus, ignore presses, and
 * pass axe along with the faded cards behind it (#5135, #5917). Gallery rather than LabelMap, whose markers are on
 * a map canvas a spec can't click. Also the admin's view of a user's dashboard, whose popup pages through that
 * user's labels in the order they were added (#6191).
 */
const {test, expect, serveAnyPano, loadAndSettle, signInAsAdmin, requireData, withoutMissingBackups} =
  require('./fixtures');
const AxeBuilder = require('@axe-core/playwright').default;
const {PAGES} = require('./pages');
const {OTHER_FORCED_STATES, AXE_OPTIONS, partitionViolations, formatViolations} = require('./a11y-allowlist');

const GALLERY = PAGES.find((p) => p.path === '/gallery');
// The a11y-allowlist.js keys for the open card.
const A11Y_STATE = OTHER_FORCED_STATES.galleryExpandedCard;
const ADMIN_USER_A11Y_STATE = OTHER_FORCED_STATES.adminUserDashboardCard;

/**
 * The label the expanded view shows, read from its ?labelId= param.
 * @param {import('@playwright/test').Page} page - The Gallery page.
 * @returns {Promise<?string>} The label id, or null with the view closed.
 */
async function shownLabelId(page) {
  return new URL(page.url()).searchParams.get('labelId');
}

test('Prev at the first card switches off with aria-disabled, keeps focus, and ignores presses', async ({page,
  context, consoleErrors}) => {
  // Lets the Maps stub stand in for a dev database's live panos.
  await serveAnyPano(context);
  // Marks the "drag to look around" hint as already seen: it fades in and out on its own clock, and axe would
  // fail its words whenever the scan lands mid-fade.
  await context.addInitScript(() => sessionStorage.setItem('psLabelDetailPanHintShown', 'true'));
  await loadAndSettle(page, context, GALLERY);

  // Card images carry `label_id_<id>`, in the order the expanded view pages through them.
  const images = page.locator('.gallery-card .static-gallery-image');
  const cardCount = await images.count();
  test.skip(cardCount < 2, `Gallery shows ${cardCount} card(s); paging needs at least two`);
  const labelIdOf = async (i) => (await images.nth(i).getAttribute('id')).replace('label_id_', '');
  const [firstId, secondId] = [await labelIdOf(0), await labelIdOf(1)];

  // The holder, not the image: a missing crop covers the image with a placeholder.
  await page.locator('.gallery-card .image-holder').nth(1).click();
  const view = page.locator('.gallery-expanded-view');
  await expect(view).toBeVisible();
  await expect.poll(() => shownLabelId(page)).toBe(secondId);
  const prev = view.locator('.label-detail__paging--prev');
  const next = view.locator('.label-detail__paging--next');
  await expect(prev).not.toHaveAttribute('aria-disabled', 'true');

  // Paging back to the first card switches off the arrow that was pressed.
  await prev.focus();
  await page.keyboard.press('Enter');
  await expect.poll(() => shownLabelId(page), 'Prev did not page back to the first card').toBe(firstId);
  await expect(prev).toHaveAttribute('aria-disabled', 'true');
  await expect(prev, 'native disabled drops focus to the body (#5135)').not.toHaveAttribute('disabled');
  await expect(prev, 'switching off moved focus off the arrow').toBeFocused();

  // Each press acts at once, so the label read right after shows its result. `force`, since Playwright otherwise
  // won't click an aria-disabled button.
  const presses = {
    Enter: () => page.keyboard.press('Enter'),
    Space: () => page.keyboard.press('Space'),
    click: () => prev.click({force: true}),
  };
  for (const [name, press] of Object.entries(presses)) {
    await press();
    expect(await shownLabelId(page), `${name} on the switched-off Prev changed the label`).toBe(firstId);
    await expect(prev, `${name} switched Prev back on`).toHaveAttribute('aria-disabled', 'true');
  }
  await prev.focus();
  await expect(prev).toBeFocused();

  // The whole page, not just the open card: the cards behind it are faded while it is open (#5917).
  await expect(page.locator('.gallery-card.expanded-view-background-card').first()).toBeAttached();
  const results = await new AxeBuilder({page}).options(AXE_OPTIONS).analyze();
  const {blocking, staleEntries} = partitionViolations(A11Y_STATE, results.violations);
  for (const entry of staleEntries) {
    test.info().annotations.push({type: 'stale-a11y-allowlist',
      description: `${A11Y_STATE}: '${entry.rule}' on '${entry.selector}' no longer fires (${entry.issue})`});
  }
  expect(formatViolations(blocking), 'Accessibility violations with a card open and Prev switched off').toEqual([]);

  // Paging forward again gives Prev somewhere to go, so it switches back on.
  await next.focus();
  await page.keyboard.press('Enter');
  await expect.poll(() => shownLabelId(page), 'Next did not page forward').toBe(secondId);
  await expect(prev).not.toHaveAttribute('aria-disabled', 'true');
  await expect(prev).not.toHaveAttribute('disabled');

  expect(withoutMissingBackups(consoleErrors)).toEqual([]);
});

/**
 * Every activity the page logs from here on, as the posted strings.
 * @param {import('@playwright/test').Page} page - The page to listen on.
 * @returns {string[]} Filled as requests go out.
 */
const logActivities = (page) => {
  const activities = [];
  page.on('request', (request) => {
    if (request.url().endsWith('/userapi/logWebpageActivity')) activities.push(JSON.parse(request.postData()));
  });
  return activities;
};

/**
 * Picks a labeler whose dashboard map shows at least two labels, the fewest such, so the walk stays short.
 *
 * The arrows step only among labels the map's filters show, and an admin's view opens with every filter open,
 * validated-incorrect labels included (#6191), so every label in the feed counts.
 * @param {import('@playwright/test').APIRequestContext} request - A request client signed in as an admin.
 * @returns {Promise<?{username: string, labelIds: number[]}>} The labeler and the label ids their map shows, in id
 *     order, or null if no one has two.
 */
async function labelerWithTwoLabels(request) {
  const stats = (await (await request.get('/adminapi/getUserStats')).json()).user_stats;
  const candidates = stats.filter((u) => u.labels >= 2).sort((a, b) => a.labels - b.labels);
  // The stat counts labels the map leaves out (no location, tutorial), so check candidates
  // against the feed itself, fewest first; the first that qualifies ends the search. Capped, generously, so data
  // where no one qualifies skips through requireData instead of running into the test timeout.
  for (const user of candidates.slice(0, 50)) {
    const response = await request.get(`/userapi/labels?userId=${user.user_id}`);
    if (!response.ok()) continue;
    const feed = await response.json();
    const labelIds = feed.features.map((f) => f.properties.label_id).sort((a, b) => a - b);
    if (labelIds.length >= 2) return {username: user.username, labelIds};
  }
  return null;
}

test('the admin\'s view of a user\'s dashboard pages through their labels in the order they were added',
  async ({page, context, consoleErrors}) => {
    await serveAnyPano(context);
    await context.addInitScript(() => sessionStorage.setItem('psLabelDetailPanHintShown', 'true'));
    await signInAsAdmin(context);
    const labeler = await labelerWithTwoLabels(context.request);
    requireData(labeler !== null, 'labeler with two mapped labels');
    const {username, labelIds} = labeler;

    const activities = logActivities(page);
    await loadAndSettle(page, context, {path: `/admin/user/${encodeURIComponent(username)}`, mapbox: true});
    // An admin reviewing a mapper sees their rejected labels too, unlike the mapper's own dashboard.
    await expect(page.locator('#filter-sidebar #incorrect')).toBeChecked();
    const shown = () => activities.map((a) => a.match(/^LabelDetail_Show_labelId=(\d+)_source=(.*)$/))
      .filter(Boolean).map(([, id, source]) => `${id}:${source}`).at(-1);

    // Map dots are canvas, so open the first label through the page's popup, as a dot click does.
    await page.evaluate(async (id) => (await window.udLabelPopupReady).showLabel(id), labelIds[0]);
    const dialog = page.locator('#label-modal');
    await expect(dialog).toBeVisible();
    const prev = dialog.locator('.label-detail__paging--prev');
    const next = dialog.locator('.label-detail__paging--next');
    // The arrows appear once the map's labels have loaded.
    await expect(next).toBeVisible();
    await expect.poll(shown).toBe(`${labelIds[0]}:AdminUserDashboard`);
    await expect(prev).toHaveAttribute('aria-disabled', 'true');
    const position = dialog.locator('.label-detail__position');
    await expect(position).toBeVisible();
    await expect(position).toHaveText(`1 of ${labelIds.length}`);

    // A switched-off Prev keeps focus and goes nowhere (#5135).
    await prev.focus();
    await page.keyboard.press('Enter');
    await expect(prev).toBeFocused();
    expect(shown()).toBe(`${labelIds[0]}:AdminUserDashboard`);

    const results = await new AxeBuilder({page}).include('#label-modal').options(AXE_OPTIONS).analyze();
    const {blocking} = partitionViolations(ADMIN_USER_A11Y_STATE, results.violations);
    expect(formatViolations(blocking), 'Accessibility violations with the card open and Prev switched off')
      .toEqual([]);

    // ArrowRight and S both step forward in label_id order; a few steps say as much as a long walk would.
    const steps = Math.min(labelIds.length - 1, 4);
    for (let i = 1; i <= steps; i++) {
      await page.keyboard.press(i % 2 ? 'ArrowRight' : 's');
      await expect.poll(shown, `step ${i} did not reach label ${labelIds[i]}`)
        .toBe(`${labelIds[i]}:AdminUserDashboard`);
      await expect(position).toHaveText(`${i + 1} of ${labelIds.length}`);
    }

    // The last label has nowhere further to go.
    if (steps < labelIds.length - 1) {
      await page.evaluate(async (id) => (await window.udLabelPopupReady).showLabel(id), labelIds.at(-1));
      await expect.poll(shown).toBe(`${labelIds.at(-1)}:AdminUserDashboard`);
    }
    await expect(position).toHaveText(`${labelIds.length} of ${labelIds.length}`);
    await expect(next).toHaveAttribute('aria-disabled', 'true');
    await expect(prev).not.toHaveAttribute('aria-disabled', 'true');

    // ArrowLeft goes back one.
    await page.keyboard.press('ArrowLeft');
    await expect.poll(shown).toBe(`${labelIds.at(-2)}:AdminUserDashboard`);
    await expect(next).not.toHaveAttribute('aria-disabled', 'true');

    // Each step names the label paged from and the page it happened on.
    expect(activities).toContain(
      `KeyboardShortcut_module=LabelPopup_action=NextLabel_labelId=${labelIds[0]}_source=AdminUserDashboard`);
    expect(activities).toContain(
      `KeyboardShortcut_module=LabelPopup_action=PrevLabel_labelId=${labelIds.at(-1)}_source=AdminUserDashboard`);
    // The labeler with the fewest labels can be the seed's one with a label on the pano that has no backup.
    expect(withoutMissingBackups(consoleErrors, {onCI: true})).toEqual([]);
  });

test('the user\'s own dashboard has no paging arrows', async ({page, context}) => {
  await signInAsAdmin(context);
  await loadAndSettle(page, context, {path: '/dashboard', mapbox: true});
  await expect(page.locator('#label-modal')).toBeAttached();
  await expect(page.locator('#label-modal .label-detail__paging')).toHaveCount(0);
});
