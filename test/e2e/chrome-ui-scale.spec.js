/**
 * The page chrome keeps its size when a tool scales its UI (#6093).
 *
 * Explore and Validate set `--ui-scale` on `<html>` (`util.applyToolScale`), and every `:root` size token is
 * `calc(<n>px * var(--ui-scale, 1))`, so a chrome rule that reaches for a token grows with the tool while the rest of
 * the navbar stays put. A plain page reproduces that exactly by setting the same property, without loading a pano.
 */
const {test, expect, loadAndSettle, STORAGE_STATE} = require('./fixtures');

// The chrome both tools render above their UI. The banner shows on every non-prod server, CI and local dev included.
const CHROME = '#header, #header *, .test-server-banner, .test-server-banner *';

const PROPERTIES = [
  'font-size', 'line-height', 'gap', 'width', 'height', 'min-width',
  'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
  'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
  'border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width',
  'border-top-left-radius', 'border-top-right-radius', 'border-bottom-left-radius', 'border-bottom-right-radius',
];

// Wide enough for the inline bar, and narrow enough for the hamburger panel (the 860px breakpoint in main.css).
const VIEWPORTS = [{width: 1280, height: 720}, {width: 800, height: 700}];

/**
 * Opens every dropdown and the hamburger panel the way Navbar.js does, by adding `.is-open`, so the rules gated on it
 * are swept too. All at once is a state no click reaches, but computed sizes don't depend on the others being shut.
 * @param {import('@playwright/test').Page} page - The loaded page.
 * @returns {Promise<void>}
 */
async function openAllMenus(page) {
  await page.evaluate(() => {
    document.querySelectorAll('#header .navbar-item').forEach((li) => {
      if (li.querySelector(':scope > .navbar-menu')) li.classList.add('is-open');
    });
    document.querySelector('#navbar')?.classList.add('is-open');
  });
}

/**
 * @param {import('@playwright/test').Page} page - The loaded page.
 * @returns {Promise<{name: string, sizes: Object<string, string>}[]>} Each chrome element's and rendered pseudo-
 *   element's computed sizes, in document order, named so a failing diff says which one moved.
 */
async function chromeSizes(page) {
  return page.evaluate(({selector, properties}) => {
    const boxes = [];
    document.querySelectorAll(selector).forEach((el, i) => {
      const classes = [...el.classList].join('.');
      const name = `${i} ${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}${classes ? `.${classes}` : ''}`;
      for (const pseudo of ['', '::before', '::after']) {
        const style = getComputedStyle(el, pseudo || null);
        if (pseudo && style.content === 'none') continue;
        const sizes = Object.fromEntries(properties.map((p) => [p, style.getPropertyValue(p)]));
        boxes.push({name: name + pseudo, sizes});
      }
    });
    return boxes;
  }, {selector: CHROME, properties: PROPERTIES});
}

/**
 * @param {import('@playwright/test').Page} page - The loaded page.
 * @param {number} scale - The tool scale to apply, as `util.applyToolScale` does.
 * @returns {Promise<void>}
 */
async function setToolScale(page, scale) {
  await page.evaluate((s) => document.documentElement.style.setProperty('--ui-scale', String(s)), scale);
}

/**
 * Flips `--ui-scale` from 1 to 2 and expects no chrome size to move, then puts the scale back.
 * @param {import('@playwright/test').Page} page - The loaded page, with the token probe in it.
 * @param {string} state - Which menu state is being swept, for the failure message.
 * @returns {Promise<void>}
 */
async function expectFlipMovesNothing(page, state) {
  const probeSize = () => page.locator('#ui-scale-probe').evaluate((el) => getComputedStyle(el).fontSize);
  expect(await probeSize(), `the token probe at --ui-scale 1, menus ${state}`).toBe('12px');
  const before = await chromeSizes(page);
  await setToolScale(page, 2);
  expect(await probeSize(), `the token probe scales with --ui-scale, menus ${state}`).toBe('24px');
  const after = await chromeSizes(page);
  await setToolScale(page, 1);

  expect(after.map((b) => b.name), `the chrome changed shape between the two snapshots, menus ${state}`)
    .toEqual(before.map((b) => b.name));
  const moved = before.flatMap(({name, sizes}, i) => PROPERTIES
    .filter((p) => sizes[p] !== after[i].sizes[p])
    .map((p) => `${name} ${p}: ${sizes[p]} -> ${after[i].sizes[p]}`));
  expect(moved, `chrome sizes that changed with --ui-scale: 2, menus ${state}`).toEqual([]);
}

/**
 * Loads /terms and sweeps the chrome under a scale flip twice: menus closed, then every menu open.
 * @param {import('@playwright/test').Page} page - The test's page.
 * @param {import('@playwright/test').BrowserContext} context - The page's context.
 * @param {{signedIn: boolean, hamburger: boolean}} expected - The navbar this run must be sweeping, asserted so a
 *   stale saved session or a moved breakpoint can't quietly turn the run into a copy of another.
 * @returns {Promise<void>}
 */
async function expectChromeUnscaled(page, context, {signedIn, hamburger}) {
  await loadAndSettle(page, context, {path: '/terms'});
  const badges = page.locator('#header .navbar-badge');
  await expect(badges).not.toHaveCount(0);
  await expect(page.locator('.test-server-banner')).toHaveCount(1);
  await expect(page.locator('#nav-user-menu'), 'the signed-in user menu').toHaveCount(signedIn ? 1 : 0);
  const toggle = page.locator('#header .navbar-menu-toggle');
  if (hamburger) await expect(toggle, 'the hamburger layout').toBeVisible();
  else await expect(toggle, 'the inline layout').toBeHidden();

  // A transition would let the second snapshot read a value still on its way to the scaled one.
  await page.addStyleTag({content: '*, *::before, *::after { transition: none !important; }'});

  // A probe styled with a token proves the flip reaches the tokens, so the comparison can't pass vacuously.
  await page.evaluate(() => {
    const probe = document.createElement('span');
    probe.id = 'ui-scale-probe';
    probe.style.font = 'var(--text-caption-semibold)';
    document.body.append(probe);
  });

  await expectFlipMovesNothing(page, 'closed');
  await openAllMenus(page);
  await expect(page.locator('#header .navbar-item.is-open > .navbar-menu').first(), 'an opened dropdown')
    .toBeVisible();
  await expectFlipMovesNothing(page, 'open');

  await setToolScale(page, 2);
  expect(await badges.evaluateAll((els) => els.map((el) => getComputedStyle(el).fontSize)))
    .toEqual(Array(await badges.count()).fill('12px'));
}

for (const viewport of VIEWPORTS) {
  const hamburger = viewport.width <= 860;
  test.describe(`at ${viewport.width}px`, () => {
    test.use({viewport});

    test('the navbar and test-server banner keep their size under a tool\'s --ui-scale', async ({page, context}) => {
      await expectChromeUnscaled(page, context, {signedIn: false, hamburger});
    });

    test.describe('signed in', () => {
      // The registered user's menu has items the anonymous one doesn't.
      test.use({storageState: STORAGE_STATE});

      test('the navbar and test-server banner keep their size under a tool\'s --ui-scale', async ({page, context}) => {
        await expectChromeUnscaled(page, context, {signedIn: true, hamburger});
      });
    });
  });
}
