/**
 * Layout of the public single-label page, `/label/:id` (#6095).
 *
 * The page lays the label card beside a rail holding the nearby-labels map and the label legend. Below
 * --breakpoint-sm (768px) the rail has to stack under the card: side by side on a phone, the card got about 160px of
 * content and the map about 100px, and the legend's names painted over each other. Each phone load measures every
 * property with a soft assertion, so one run names everything that is wrong rather than only the first.
 *
 * The card itself is measured by phone-viewport.spec.js; this spec checks only what the page around it does to it.
 * The page builds a pano, which the Google Maps stub stands in for (`serveAnyPano`).
 */
const {test, expect, stubMapbox, serveAnyPano, firstGalleryLabelId, withoutMissingBackups, horizontalOverflowReport,
  PHONE_DEVICE} = require('./fixtures');

// Larger than any deployment's counts, so the stats band is measured at its widest rather than at the seed's.
const WORST_CASE_STATS = {
  labels: {count: 9_876_543},
  validations: {combined: {total_validations: 98_765_432}},
  km_explored_no_overlap: 98_765,
};

// The longest label-type name in English, written into the card's title so its wrap is measured at a known length.
const LONG_TITLE = 'Missing Curb Ramp';

// German's Explore call to action, whose first word is the longest unbreakable run any locale puts in a button.
const GERMAN_EXPLORE_CTA = 'Barrierefreiheitsprobleme in Seattle, WA finden';

/**
 * Loads a label's page and waits until its card has a pano and its stats band is filled.
 *
 * @param {import('@playwright/test').Page} page - The test's page.
 * @param {import('@playwright/test').BrowserContext} context - The page's context.
 */
async function loadLabelPage(page, context) {
  // Slow from the first step: Gallery, then the page's card, pano and map, late in a full run.
  test.slow();
  await stubMapbox(context);
  await serveAnyPano(context);
  await context.route('**/v3/api/overallStats*', (route) => route.fulfill({json: WORST_CASE_STATS}));
  const labelId = await firstGalleryLabelId(page, context);

  const response = await page.goto(`/label/${labelId}`);
  expect(response.status(), `/label/${labelId} responded ${response.status()}`).toBeLessThan(400);
  await expect(page.locator('.spotlight__detail .label-detail__pano-loading')).toBeHidden({timeout: 30_000});
  await expect(page.locator('.spotlight__detail .label-detail__title')).not.toBeEmpty();
  await expect(page.locator('#spotlight-stats')).toBeVisible();
}

/**
 * Writes the worst-case strings into the page, then measures it.
 *
 * Authored through the DOM because the strings under test vary by label, city and locale. The title is written last
 * thing before measuring because the card sets it when the label loads, which has finished by now.
 *
 * @param {import('@playwright/test').Page} page - The loaded label page.
 * @param {Object} [opts] - Options.
 * @param {boolean} [opts.germanCta=false] - Put the German Explore call to action in its button first.
 * @returns {Promise<Object>} Rects (as plain {left, right, top, bottom, width, height}) and derived facts.
 */
function measure(page, {germanCta = false} = {}) {
  return page.evaluate(async ({title, cta, germanCta}) => {
    const rect = (r) => ({left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width,
      height: r.height});
    const box = (el) => (el ? rect(el.getBoundingClientRect()) : null);
    // An element's rect can report the box it was squeezed into while its text paints past it, so text is measured
    // by its ink (a Range over its contents).
    const ink = (el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return rect(range.getBoundingClientRect());
    };

    const titleEl = document.querySelector('.spotlight__detail .label-detail__title');
    titleEl.textContent = title;
    const ctaEl = document.getElementById('spotlight-explore-cta');
    if (germanCta) ctaEl.textContent = cta;
    await document.fonts.ready;
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));

    const visible = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility === 'visible';
    const footer = document.querySelector('.spotlight__detail .label-detail__footer');
    return {
      viewportWidth: document.documentElement.clientWidth,
      cols: box(document.querySelector('.spotlight__cols')),
      detail: box(document.querySelector('.spotlight__detail-col')),
      side: box(document.querySelector('.spotlight__side')),
      map: box(document.getElementById('spotlight-map')),
      legend: box(document.querySelector('.spotlight-legend')),
      legendItems: [...document.querySelectorAll('.spotlight-legend__item')].map((item) => ({
        name: item.textContent.trim(),
        item: box(item),
        ink: ink(item.lastElementChild),
      })),
      title: ink(titleEl),
      titleLineHeight: parseFloat(getComputedStyle(titleEl).lineHeight),
      footerButtons: footer ? [...footer.children].filter(visible).map((el) => ({
        name: el.className,
        box: box(el),
      })) : [],
      cta: {box: box(ctaEl), ink: ink(ctaEl)},
      ctaPanel: box(document.querySelector('.spotlight-cta')),
    };
  }, {title: LONG_TITLE, cta: GERMAN_EXPLORE_CTA, germanCta});
}

/** @returns {boolean} Whether box `a` lies inside box `b`, allowing sub-pixel rounding. */
const inside = (a, b) => a.left >= b.left - 0.5 && a.right <= b.right + 0.5 && a.top >= b.top - 0.5
  && a.bottom <= b.bottom + 0.5;

/** @returns {boolean} Whether boxes `a` and `b` overlap by more than sub-pixel rounding. */
const intersect = (a, b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5
  && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5;

/**
 * Asserts the phone layout: the rail stacked under the card, both full width, a usable map, a legible legend and title,
 * and no overflow or errors.
 *
 * @param {import('@playwright/test').Page} page - The loaded label page, at a phone viewport.
 * @param {string[]} consoleErrors - The test's consoleErrors.
 * @param {Object} [opts] - Options.
 * @param {boolean} [opts.germanCta=false] - Also check the German Explore call to action stays in its panel.
 */
async function checkPhoneLayout(page, consoleErrors, {germanCta = false} = {}) {
  const m = await measure(page, {germanCta});
  const at = `at ${m.viewportWidth}px`;

  expect.soft(m.side.top, `the side rail sits beside the card instead of under it ${at}: ${JSON.stringify(m)}`)
    .toBeGreaterThanOrEqual(m.detail.bottom - 1);
  expect.soft(Math.abs(m.detail.width - m.cols.width), `the card is narrower than the content column ${at}`)
    .toBeLessThanOrEqual(1);
  expect.soft(Math.abs(m.side.width - m.cols.width), `the side rail is narrower than the content column ${at}`)
    .toBeLessThanOrEqual(1);

  if (m.map) {
    expect.soft(m.map.width, `the nearby map is ${Math.round(m.map.width)}px wide ${at}`)
      .toBeGreaterThanOrEqual(0.8 * m.viewportWidth);
  } else {
    test.info().annotations.push({type: 'skip', description: 'the map check: this label has no location, so no map'});
  }

  for (const {name, item, ink} of m.legendItems) {
    expect.soft(inside(ink, item), `legend "${name}" paints outside its item ${at}: ${JSON.stringify({item, ink})}`)
      .toBe(true);
    expect.soft(inside(ink, m.legend), `legend "${name}" paints outside the legend ${at}`).toBe(true);
  }
  const collisions = [];
  for (let i = 0; i < m.legendItems.length; i++) {
    for (let j = i + 1; j < m.legendItems.length; j++) {
      if (intersect(m.legendItems[i].ink, m.legendItems[j].ink)) {
        collisions.push(`"${m.legendItems[i].name}" and "${m.legendItems[j].name}"`);
      }
    }
  }
  expect.soft(collisions, `legend names paint over each other ${at}`).toEqual([]);

  expect.soft(m.title.height, `"${LONG_TITLE}" takes more than two lines ${at}`)
    .toBeLessThanOrEqual(2 * m.titleLineHeight + 1);

  // How many buttons the footer shows depends on the viewer, so this guards the row rather than a count.
  const tops = m.footerButtons.map((b) => b.box.top);
  expect.soft(tops.length, `the card shows no footer buttons ${at}`).toBeGreaterThan(0);
  expect.soft(Math.max(...tops) - Math.min(...tops), `the card's footer buttons wrap ${at}: ` +
    JSON.stringify(m.footerButtons)).toBeLessThanOrEqual(2);

  if (germanCta) {
    expect.soft(inside(m.cta.box, m.ctaPanel), `the German Explore button leaves its panel ${at}: ` +
      JSON.stringify(m.cta)).toBe(true);
    expect.soft(inside(m.cta.ink, m.ctaPanel), `the German Explore text paints outside its panel ${at}`).toBe(true);
  }

  const report = await horizontalOverflowReport(page);
  expect.soft(report.offenders, `${report.offenderCount} element(s) overflow the ${report.viewportWidth}px viewport`)
    .toEqual([]);
  expect.soft(report.pageScrollWidth, `the page scrollWidth exceeds the ${report.viewportWidth}px viewport`)
    .toBeLessThanOrEqual(report.viewportWidth + 1);
  expect.soft(withoutMissingBackups(consoleErrors)).toEqual([]);
}

test.describe('label page at a phone viewport (390px)', () => {
  test.use(PHONE_DEVICE);

  test('label page stacks its map and legend under the card', async ({page, context, consoleErrors}) => {
    await loadLabelPage(page, context);
    await checkPhoneLayout(page, consoleErrors);
  });
});

test.describe('label page at a narrow phone viewport (320px)', () => {
  test.use({...PHONE_DEVICE, viewport: {width: 320, height: 653}});

  test('label page stacks its map and legend under the card, and keeps a German button in its panel', async ({page,
    context, consoleErrors}) => {
    await loadLabelPage(page, context);
    await checkPhoneLayout(page, consoleErrors, {germanCta: true});
  });
});

test.describe('label page on a desktop', () => {
  /**
   * Resizes the viewport and reports how the card and the rail sit.
   *
   * @param {import('@playwright/test').Page} page - The loaded label page.
   * @param {number} width - The viewport width.
   * @param {number} height - The viewport height.
   * @returns {Promise<Object>} The measurements, plus `twoColumns` and `ratio` (card width over rail width).
   */
  async function at(page, width, height) {
    await page.setViewportSize({width, height});
    const m = await measure(page);
    return {
      ...m,
      twoColumns: m.side.left >= m.detail.right - 1 && Math.abs(m.side.top - m.detail.top) <= 1,
      ratio: m.detail.width / m.side.width,
    };
  }

  test('label page keeps two columns down to 769px and stacks at 768px', async ({page, context, consoleErrors}) => {
    await page.setViewportSize({width: 1280, height: 800});
    await loadLabelPage(page, context);

    const wide = await at(page, 1280, 800);
    expect.soft(wide.twoColumns, `1280px: ${JSON.stringify({detail: wide.detail, side: wide.side})}`).toBe(true);
    expect.soft(wide.ratio, '1280px: the card and the rail are not about 1.5:1').toBeGreaterThan(1.4);
    expect.soft(wide.ratio, '1280px: the card and the rail are not about 1.5:1').toBeLessThan(1.6);
    const [first, second] = wide.legendItems;
    expect.soft(second.item.left > first.item.right && Math.abs(second.item.top - first.item.top) <= 1,
      '1280px: the legend is not in two columns').toBe(true);

    // A phone turned sideways under a desktop UA: wider than the breakpoint, so still two columns.
    const landscape = await at(page, 844, 390);
    expect.soft(landscape.twoColumns, '844px: not two columns').toBe(true);
    const report = await horizontalOverflowReport(page);
    expect.soft(report.offenders, `844px: ${report.offenderCount} element(s) overflow the viewport`).toEqual([]);

    expect.soft((await at(page, 769, 900)).twoColumns, '769px: not two columns').toBe(true);

    const stacked = await at(page, 768, 900);
    expect.soft(stacked.twoColumns, '768px: still two columns').toBe(false);
    expect.soft(stacked.side.top, '768px: the rail is not under the card').toBeGreaterThanOrEqual(stacked.detail.bottom
      - 1);

    expect.soft(withoutMissingBackups(consoleErrors)).toEqual([]);
  });
});
