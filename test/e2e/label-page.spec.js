/**
 * Layout of the public single-label page, `/label/:id` (#6095), and the heading it opens with (#6167).
 *
 * The page lays the label card beside a rail holding the nearby-labels map and the label legend. Below
 * --breakpoint-sm (768px) the rail has to stack under the card: side by side on a phone, the card got about 160px of
 * content and the map about 100px, and the legend's names painted over each other. Each phone load measures every
 * property with a soft assertion, so one run names everything that is wrong rather than only the first.
 *
 * The card itself is measured by phone-viewport.spec.js; this spec checks only what the page around it does to it.
 * The page builds a pano, which the Google Maps stub stands in for (`serveAnyPano`).
 */
const {test, expect, serveAnyPano, actAsPerson, firstGalleryLabelId, withoutMissingBackups, horizontalOverflowReport,
  PHONE_DEVICE} = require('./fixtures');

// Larger than any deployment's counts, so the stats band is measured at its widest rather than at the seed's.
const WORST_CASE_STATS = {
  labels: {count: 10_864_197, count_from_ai: 987_654},
  validations: {human: {total_validations: 98_765_432}, ai: {total_validations: 9_876_543}},
  km_mapped: 98_765,
};

// The longest label-type name in English, written into the card's title so its wrap is measured at a known length.
const LONG_TITLE = 'Can\'t See the Sidewalk';

// Dutch's Explore call to action, whose second word is the longest unbreakable run any locale puts in a button.
const LONG_EXPLORE_CTA = 'Vind toegankelijkheidsproblemen in Seattle, WA';

// German's legend names, the longest words any locale puts in the legend.
const GERMAN_LEGEND = ['Trottoirabsenkung', 'Fehlende Trottoirabsenkung', 'Hindernis im Weg', 'Oberflächenproblem',
  'Markierter Fussgängerstreifen', 'Fussgänger:innensignal', 'Kein Trottoir', 'Trottoir nicht sichtbar', 'Andere'];

// One legend entry per label type (LabelType.ordered); checked first so a missing legend can't pass by looping over
// nothing.
const LEGEND_ITEM_COUNT = 9;

/**
 * Loads a label's page and waits until its card has a pano and its stats band is filled.
 *
 * @param {import('@playwright/test').Page} page - The test's page.
 * @param {import('@playwright/test').BrowserContext} context - The page's context.
 */
async function loadLabelPage(page, context) {
  // Slow from the first step: Gallery, then the page's card, pano and map, late in a full run.
  test.slow();
  await serveAnyPano(context);
  await context.route('**/v3/api/overallStats*', (route) => route.fulfill({json: WORST_CASE_STATS}));
  const labelId = await firstGalleryLabelId(page, context);

  const response = await page.goto(`/label/${labelId}`);
  expect(response.status(), `/label/${labelId} responded ${response.status()}`).toBeLessThan(400);
  await actAsPerson(page);
  // Only the date proves the label arrived: the title is served with the page, and the loading notice starts hidden.
  await expect(page.locator('.spotlight__detail .label-detail__timestamp')).not.toBeEmpty({timeout: 30_000});
  await expect(page.locator('.spotlight__detail .label-detail__pano-loading')).toBeHidden({timeout: 30_000});
  await expect(page.locator('#spotlight-stats')).toBeVisible();
  // A label with a location gets the nearby map. Its canvas means the map was built, so an error building it is logged
  // before the console check; the nearby-labels fetch that follows may still be in flight.
  if (await page.locator('#spotlight-map').count()) {
    await expect(page.locator('#spotlight-map .maplibregl-canvas')).toBeVisible();
  }
}

/**
 * Writes the worst-case strings into the page, then measures it.
 *
 * Authored through the DOM because the strings under test vary by label, city and locale. The title goes into the
 * type trigger's visible name, beside its icon, because the card sets it when the label loads, which has finished
 * by now.
 *
 * @param {import('@playwright/test').Page} page - The loaded label page.
 * @param {Object} [opts] - Options.
 * @param {boolean} [opts.longCta=false] - Put the Dutch Explore call to action in its button first.
 * @param {boolean} [opts.germanLegend=false] - Put the German label-type names in the legend first.
 * @returns {Promise<Object>} Rects (as plain {left, right, top, bottom, width, height}) and derived facts.
 */
function measure(page, {longCta = false, germanLegend = false} = {}) {
  return page.evaluate(async ({title, cta, legendNames, longCta, germanLegend}) => {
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

    const visible = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility === 'visible';
    // The trigger renders a plain and a button form of the name; only the one on screen is measured.
    const titleEl = [...document.querySelectorAll('.spotlight__detail .label-type-trigger__name')].find(visible);
    titleEl.textContent = title;
    const ctaEl = document.getElementById('spotlight-explore-cta');
    if (longCta) ctaEl.textContent = cta;
    const legendEls = [...document.querySelectorAll('.spotlight-legend__item')];
    if (germanLegend) legendEls.forEach((item, i) => { item.lastElementChild.textContent = legendNames[i]; });
    await document.fonts.ready;
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));

    // One rect per line box: a Range over the text reports each line the name wraps onto.
    const titleRange = document.createRange();
    titleRange.selectNodeContents(titleEl);
    const titleLines = new Set([...titleRange.getClientRects()].filter((r) => r.width > 0)
      .map((r) => Math.round(r.top))).size;
    const footer = document.querySelector('.spotlight__detail .label-detail__footer');
    return {
      viewportWidth: document.documentElement.clientWidth,
      cols: box(document.querySelector('.spotlight__cols')),
      detail: box(document.querySelector('.spotlight__detail-col')),
      side: box(document.querySelector('.spotlight__side')),
      map: box(document.getElementById('spotlight-map')),
      legend: box(document.querySelector('.spotlight-legend')),
      legendItems: legendEls.map((item) => ({
        name: item.textContent.trim(),
        item: box(item),
        ink: ink(item.lastElementChild),
      })),
      title: ink(titleEl),
      titleLines,
      footerButtons: footer ? [...footer.children].filter(visible).map((el) => ({
        name: el.className,
        box: box(el),
      })) : [],
      cta: {box: box(ctaEl), ink: ink(ctaEl)},
      ctaPanel: box(document.querySelector('.spotlight-cta')),
    };
  }, {title: LONG_TITLE, cta: LONG_EXPLORE_CTA, legendNames: GERMAN_LEGEND, longCta, germanLegend});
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
 * @param {boolean} [opts.longCta=false] - Also check the Dutch Explore call to action stays in its panel.
 */
async function checkPhoneLayout(page, consoleErrors, {longCta = false} = {}) {
  const m = await measure(page, {longCta});
  const at = `at ${m.viewportWidth}px`;

  expect.soft(m.side.top, `the side rail sits beside the card instead of under it ${at}: ${JSON.stringify(m)}`)
    .toBeGreaterThanOrEqual(m.detail.bottom - 1);
  expect.soft(Math.abs(m.detail.width - m.cols.width), `the card is narrower than the content column ${at}`)
    .toBeLessThanOrEqual(1);
  expect.soft(Math.abs(m.side.width - m.cols.width), `the side rail is narrower than the content column ${at}`)
    .toBeLessThanOrEqual(1);

  if (m.map) {
    // Against the content column: the map card's own padding and border are all that may come off it.
    expect.soft(m.map.width, `the nearby map is ${Math.round(m.map.width)}px of a ${m.cols.width}px column ${at}`)
      .toBeGreaterThanOrEqual(0.8 * m.cols.width);
    expect.soft(m.map.height, `the nearby map has no height ${at}`).toBeGreaterThan(0);
    expect.soft(m.map.height, `the nearby map is ${Math.round(m.map.width)}×${Math.round(m.map.height)}, taller ` +
      `than wide, ${at}`).toBeLessThan(m.map.width);
  } else {
    test.info().annotations.push({type: 'skip', description: 'the map check: this label has no location, so no map'});
  }

  expect(m.legendItems, `the legend has the wrong number of entries ${at}`).toHaveLength(LEGEND_ITEM_COUNT);
  // At --breakpoint-xs and below the legend is one column.
  const [first, second] = m.legendItems;
  expect.soft(second.item.top, `the legend is not one column ${at}`).toBeGreaterThanOrEqual(first.item.bottom - 0.5);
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

  expect.soft(m.titleLines, `"${LONG_TITLE}" takes more than two lines ${at}`).toBeLessThanOrEqual(2);
  expect.soft(m.titleLines, `"${LONG_TITLE}" renders no line at all ${at}`).toBeGreaterThanOrEqual(1);

  // How many buttons the footer shows depends on the viewer, so this guards the row rather than a count.
  const tops = m.footerButtons.map((b) => b.box.top);
  expect.soft(tops.length, `the card shows no footer buttons ${at}`).toBeGreaterThan(0);
  expect.soft(Math.max(...tops) - Math.min(...tops), `the card's footer buttons wrap ${at}: ` +
    JSON.stringify(m.footerButtons)).toBeLessThanOrEqual(2);

  // A guard: the button fits already, and this keeps it fitting.
  if (longCta) {
    expect.soft(inside(m.cta.box, m.ctaPanel), `the Dutch Explore button leaves its panel ${at}: ` +
      JSON.stringify(m.cta)).toBe(true);
    expect.soft(inside(m.cta.ink, m.ctaPanel), `the Dutch Explore text paints outside its panel ${at}`).toBe(true);
    expect.soft(inside(m.cta.ink, m.cta.box), `the Dutch Explore text paints outside its button ${at}`).toBe(true);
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

  test('label page stacks its map and legend under the card, and keeps a Dutch button in its panel', async ({page,
    context, consoleErrors}) => {
    await loadLabelPage(page, context);
    await checkPhoneLayout(page, consoleErrors, {longCta: true});
  });
});

test.describe('label page on a desktop', () => {
  /**
   * Resizes the viewport and reports how the card and the rail sit.
   *
   * @param {import('@playwright/test').Page} page - The loaded label page.
   * @param {number} width - The viewport width.
   * @param {number} height - The viewport height.
   * @param {Object} [opts] - Passed to measure.
   * @returns {Promise<Object>} The measurements, plus `twoColumns` and `ratio` (card width over rail width).
   */
  async function at(page, width, height, opts = {}) {
    await page.setViewportSize({width, height});
    const m = await measure(page, opts);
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
    expect.soft(report.pageScrollWidth, '844px: the page scrollWidth exceeds the viewport')
      .toBeLessThanOrEqual(report.viewportWidth + 1);

    // The narrowest two-column width, where each legend track is narrowest, with the longest words any locale has.
    const narrowest = await at(page, 769, 900, {germanLegend: true});
    expect.soft(narrowest.twoColumns, '769px: not two columns').toBe(true);
    expect(narrowest.legendItems, '769px: the legend has the wrong number of entries').toHaveLength(LEGEND_ITEM_COUNT);
    for (const {name, item, ink} of narrowest.legendItems) {
      expect.soft(inside(ink, item), `769px: legend "${name}" paints outside its item: ${JSON.stringify({item, ink})}`)
        .toBe(true);
      expect.soft(inside(ink, narrowest.legend), `769px: legend "${name}" paints outside the legend`).toBe(true);
    }
    const [narrowFirst, narrowSecond] = narrowest.legendItems;
    expect.soft(narrowSecond.item.left > narrowFirst.item.right
      && Math.abs(narrowSecond.item.top - narrowFirst.item.top) <= 1, '769px: the legend is not in two columns')
      .toBe(true);
    const narrowReport = await horizontalOverflowReport(page);
    expect.soft(narrowReport.offenders, `769px: ${narrowReport.offenderCount} element(s) overflow the viewport`)
      .toEqual([]);

    const stacked = await at(page, 768, 900);
    expect.soft(stacked.twoColumns, '768px: still two columns').toBe(false);
    expect.soft(stacked.side.top, '768px: the rail is not under the card').toBeGreaterThanOrEqual(stacked.detail.bottom
      - 1);
    // Stacked, the map is as wide as the column; it stays landscape and keeps its desktop height as a ceiling.
    if (stacked.map) {
      expect.soft(stacked.map.height, `768px: the map is ${Math.round(stacked.map.width)}×` +
        `${Math.round(stacked.map.height)}, not landscape`).toBeLessThan(stacked.map.width);
      expect.soft(stacked.map.height, '768px: the map is taller than 380px').toBeLessThanOrEqual(380.5);
    }

    expect.soft(withoutMissingBackups(consoleErrors)).toEqual([]);
  });
});

// A crawler that runs no script must still find the page's one <h1>, and site scanners flag an empty one.
test('label page names its label type in its only <h1>, before any script runs', async ({page, context}) => {
  const labelId = await firstGalleryLabelId(page, context);
  const html = await (await page.request.get(`/label/${labelId}`)).text();
  const h1s = [...html.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/g)].map((m) => m[1].replace(/<[^>]*>/g, '').trim());
  expect(h1s).toHaveLength(1);
  expect(h1s[0]).not.toBe('');
});
