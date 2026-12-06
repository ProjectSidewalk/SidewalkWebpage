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
 * Loads /terms, opens the menus, flips `--ui-scale` to 2 and expects no chrome size to move.
 * @param {import('@playwright/test').Page} page - The test's page.
 * @param {import('@playwright/test').BrowserContext} context - The page's context.
 * @returns {Promise<void>}
 */
async function expectChromeUnscaled(page, context) {
  await loadAndSettle(page, context, {path: '/terms'});
  const badges = page.locator('#header .navbar-badge');
  await expect(badges).not.toHaveCount(0);
  await expect(page.locator('.test-server-banner')).toHaveCount(1);
  await openAllMenus(page);

  // A transition would let the second snapshot read a value still on its way to the scaled one.
  await page.addStyleTag({content: '*, *::before, *::after { transition: none !important; }'});

  // A probe styled with a token proves the flip below reaches the tokens, so the comparison can't pass vacuously.
  await page.evaluate(() => {
    const probe = document.createElement('span');
    probe.id = 'ui-scale-probe';
    probe.style.font = 'var(--text-caption-semibold)';
    document.body.append(probe);
  });
  const probeSize = () => page.locator('#ui-scale-probe').evaluate((el) => getComputedStyle(el).fontSize);
  expect(await probeSize()).toBe('12px');

  const before = await chromeSizes(page);
  await setToolScale(page, 2);
  expect(await probeSize(), 'the token probe scales with --ui-scale').toBe('24px');
  const after = await chromeSizes(page);

  expect(after.map((b) => b.name), 'the chrome changed shape between the two snapshots')
    .toEqual(before.map((b) => b.name));
  const moved = before.flatMap(({name, sizes}, i) => PROPERTIES
    .filter((p) => sizes[p] !== after[i].sizes[p])
    .map((p) => `${name} ${p}: ${sizes[p]} -> ${after[i].sizes[p]}`));
  expect(moved, 'chrome sizes that changed with --ui-scale: 2').toEqual([]);
  expect(await badges.evaluateAll((els) => els.map((el) => getComputedStyle(el).fontSize)))
    .toEqual(Array(await badges.count()).fill('12px'));
}

for (const viewport of VIEWPORTS) {
  test.describe(`at ${viewport.width}px`, () => {
    test.use({viewport});

    test('the navbar and test-server banner keep their size under a tool\'s --ui-scale', async ({page, context}) => {
      await expectChromeUnscaled(page, context);
    });

    test.describe('signed in', () => {
      // The registered user's menu has items the anonymous one doesn't.
      test.use({storageState: STORAGE_STATE});

      test('the navbar and test-server banner keep their size under a tool\'s --ui-scale', async ({page, context}) => {
        await expectChromeUnscaled(page, context);
      });
    });
  });
}
