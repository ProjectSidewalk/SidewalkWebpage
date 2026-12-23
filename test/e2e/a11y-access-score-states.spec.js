/**
 * Accessibility coverage for the AccessScore tool's neighborhood states (#6152), which a11y.spec.js's walk of
 * /accessScore never reaches: it loads the page with nothing selected. Each state is forced from the stubbed fixture
 * city (fixtures/accessScoreStubs.js), so it renders the same on a populated dev DB and CI's seeded one, and each
 * test asserts its state is on screen before axe runs: a state that quietly failed to open would otherwise hand
 * axe the bare page and pass.
 */
const AxeBuilder = require('@axe-core/playwright').default;
const {test, expect, stubMapbox, stubMapBaseLayers, waitForAppReady} = require('./fixtures');
const {stubFeeds, stubRegionGrades, waitForTool} = require('./fixtures/accessScoreStubs');
const {OTHER_FORCED_STATES, AXE_OPTIONS, partitionViolations, formatViolations} = require('./a11y-allowlist');

/**
 * Runs axe over the page and fails on any violation the allowlist does not hold for this state.
 * @param {import('@playwright/test').Page} page - The page, its state already on screen.
 * @param {string} key - The state's allowlist key.
 * @returns {Promise<void>}
 */
async function expectAccessible(page, key) {
  // The shared #ps-tooltip (common/psTooltip.js) a focused trigger shows hangs off <body>, outside every landmark,
  // on every page that has one; that is the site's to settle, not a state of this tool's.
  const results = await new AxeBuilder({page}).options(AXE_OPTIONS).exclude('#ps-tooltip').analyze();
  const {blocking, allowedCount, staleEntries} = partitionViolations(key, results.violations);
  for (const entry of staleEntries) {
    test.info().annotations.push({type: 'stale-a11y-allowlist',
      description: `${key}: '${entry.rule}'${entry.selector ? ` on '${entry.selector}'` : ''} no longer fires (${entry.issue})`});
  }
  expect(formatViolations(blocking), `${key}: non-allowlisted violations, ${allowedCount} allowlisted`).toEqual([]);
}

/**
 * Opens the tool on the fixture city of three neighborhoods: two scored, one explored too little to score.
 * @param {import('@playwright/test').Page} page - The page.
 * @param {string} query - The URL's query, without the `?`.
 * @returns {Promise<void>}
 */
async function openTool(page, query) {
  await page.setViewportSize({width: 1440, height: 900});
  await page.goto(`/accessScore?${query}`);
  await waitForAppReady(page);
  await waitForTool(page);
}

test.describe('a11y: /accessScore neighborhood states', () => {
  test.beforeEach(async ({context}) => {
    await stubMapbox(context);
    await stubMapBaseLayers(context);
    await stubFeeds(context);
    await stubRegionGrades(context);
    await context.route('**/v3/api/streetGrade*', (route) => route.fulfill({json: {
      street_edge_id: 2, profile: {spacing_meters: 50, elevations_meters: [100, 102, 104]},
    }}));
  });

  test('a scored neighborhood\'s panel meets WCAG 2.1 AA and the structure rules', async ({page, consoleErrors}) => {
    await openTool(page, 'unit=regions&sel=1');
    const panel = page.locator('#acs-panel');
    await expect(panel).toHaveAttribute('data-acs-kind', 'region');
    await expect(panel.locator('.acs-panel__score')).toBeVisible();
    await expect(panel.locator('[data-acs-driver]').first()).toBeVisible();
    await expect(panel.locator('.acs-region__street').first()).toBeVisible();
    await expectAccessible(page, OTHER_FORCED_STATES.accessScoreScored);
    expect(consoleErrors).toEqual([]);
  });

  test('an unscored neighborhood\'s panel meets WCAG 2.1 AA and the structure rules', async ({page, consoleErrors}) => {
    await openTool(page, 'unit=regions&sel=3');
    const panel = page.locator('#acs-panel');
    await expect(panel.locator('.acs-card__state')).toHaveText('Not scored yet');
    await expect(panel.locator('[data-acs-hop="HelpExplore"]')).toBeVisible();
    await expectAccessible(page, OTHER_FORCED_STATES.accessScoreUnscored);
    expect(consoleErrors).toEqual([]);
  });

  test('the card a focused ranked row shows meets WCAG 2.1 AA and the structure rules', async ({page, consoleErrors}) => {
    await openTool(page, 'unit=regions');
    await page.locator('[data-acs-city-report="rank-city-report"]').focus();
    await page.keyboard.press('Tab');
    await expect(page.locator('.acs-rank__row').first()).toBeFocused();
    await expect(page.locator('.acs-tooltip .acs-card')).toBeVisible();
    await expectAccessible(page, OTHER_FORCED_STATES.accessScoreRowCard);
    expect(consoleErrors).toEqual([]);
  });

  test('the street panel a neighborhood hands off to meets WCAG 2.1 AA and the structure rules',
    async ({page, consoleErrors}) => {
      await openTool(page, 'unit=regions&sel=1');
      await page.locator('#acs-panel .acs-region__street').first().click();
      await expect(page.locator('#acs-panel')).not.toHaveAttribute('data-acs-kind', 'region');
      await expect(page.locator('#acs-panel .acs-panel__region-link')).toBeVisible();
      await expectAccessible(page, OTHER_FORCED_STATES.accessScoreHandOff);
      expect(consoleErrors).toEqual([]);
    });
});
