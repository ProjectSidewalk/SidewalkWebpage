/**
 * The page chrome keeps its size when a tool scales its UI (#6093).
 *
 * Explore and Validate set `--ui-scale` on `<html>` (`util.applyToolScale`), and every `:root` size token is
 * `calc(<n>px * var(--ui-scale, 1))`, so a chrome rule that reaches for a token grows with the tool while the rest of
 * the navbar stays put. A plain page reproduces that exactly by setting the same property, without loading a pano.
 */
const {test, expect, loadAndSettle} = require('./fixtures');

// The chrome both tools render above their UI. The banner shows on every non-prod server, CI and local dev included.
const CHROME = '#header, #header *, .test-server-banner, .test-server-banner *';

// Margins are left out: the global `p, ul, ol` margin token reaches closed menu lists, which override it once open.
const PROPERTIES = [
  'font-size', 'line-height', 'gap',
  'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
  'border-top-left-radius', 'border-top-right-radius', 'border-bottom-left-radius', 'border-bottom-right-radius',
];

/**
 * @param {import('@playwright/test').Page} page - The loaded page.
 * @returns {Promise<Object<string, Object<string, string>>>} Each chrome element's computed sizes, keyed by a path
 *   that names the element, so a failing diff says which one moved.
 */
async function chromeSizes(page) {
  return page.evaluate(({selector, properties}) => {
    const sizes = {};
    document.querySelectorAll(selector).forEach((el, i) => {
      const classes = [...el.classList].join('.');
      const key = `${i} ${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}${classes ? `.${classes}` : ''}`;
      const style = getComputedStyle(el);
      sizes[key] = Object.fromEntries(properties.map((p) => [p, style.getPropertyValue(p)]));
    });
    return sizes;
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

test('the navbar and test-server banner keep their size under a tool\'s --ui-scale', async ({page, context}) => {
  await loadAndSettle(page, context, {path: '/terms'});
  const badge = page.locator('#header .navbar-badge');
  await expect(badge).toHaveCount(1);
  await expect(page.locator('.test-server-banner')).toHaveCount(1);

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

  const moved = Object.keys(before).flatMap((key) => PROPERTIES
    .filter((p) => before[key][p] !== after[key][p])
    .map((p) => `${key} ${p}: ${before[key][p]} -> ${after[key][p]}`));
  expect(moved, 'chrome sizes that changed with --ui-scale: 2').toEqual([]);
  expect(await badge.evaluate((el) => getComputedStyle(el).fontSize)).toBe('12px');
});
