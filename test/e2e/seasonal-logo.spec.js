/**
 * Seasonal logo decorations (#6185, models.utils.SeasonalTheme). SeasonalThemeSpec covers which season a date gets;
 * only a browser can say the season's files were served (a wrong path is a broken image with a clean console) and
 * that the padded navbar art leaves the wordmark exactly where the plain logo puts it. Gallery is used because it
 * carries the navbar, the full-page loading icon and the label card. The loader-layout group (#6244) turns scripts off,
 * so no pano is built and the start-up overlay stays up to be measured. The last group needs no app: it rasterises each navbar
 * file and checks nothing is cut off at its edges (#6200, the Christmas Eve sleigh runner).
 */
const fs = require('fs');
const path = require('path');
const {test, expect, stubMapbox, waitForAppReady, PHONE_DEVICE} = require('./fixtures');
const {PAGES} = require('./pages');

const GALLERY = PAGES.find((p) => p.path === '/gallery');

/**
 * Opens Gallery with a `?season=` override. Not loadAndSettle: Gallery rewrites its URL to its own filter state,
 * which drops the override, and loadAndSettle reads that as a redirect.
 * @param {import('@playwright/test').Page} page - The page to load into.
 * @param {import('@playwright/test').BrowserContext} context - Its context, for the page table's stubs.
 * @param {string} season - A SeasonalTheme season id, or 'none'.
 * @returns {Promise<void>}
 */
async function openWithSeason(page, context, season) {
  if (GALLERY.mapbox) await stubMapbox(context);
  const response = await page.goto(`/gallery?season=${season}`);
  expect(response.status()).toBeLessThan(400);
  await waitForAppReady(page);
}

/**
 * Whether an image finished loading with real pixels.
 * @param {import('@playwright/test').Locator} img - The image.
 * @returns {Promise<boolean>}
 */
async function loaded(img) {
  return img.evaluate((el) => el.complete && el.naturalWidth > 0);
}

// Each season's navbar logo and loading icon (#6195) come from the same art, so they're served as a pair.
const SEASONS = [
  {season: 'christmas', navbar: 'navbar-christmas', loader: 'seasonal/loader-christmas'},
  // The navbar hat is too small for the year's digits, so one navbar file serves every year; the loader has them.
  {season: 'new-year', navbar: 'navbar-new-year', loader: 'seasonal/loader-new-year-\\d{4}'},
  {season: 'earth-day', navbar: 'navbar-earth-day', loader: 'seasonal/loader-earth-day'},
];

/**
 * Checks a loading icon is served from the expected file and has loaded.
 * @param {import('@playwright/test').Locator} icon - The icon's image.
 * @param {string} file - Its path under images/, without `.svg`, as a regex source.
 * @param {string|RegExp} alt - Its alt text; empty where the text beside it already says what is loading.
 * @returns {Promise<void>}
 */
async function expectIcon(icon, file, alt) {
  // A staged build serves files under their digest, `<digest>-<name>.svg`; the dev server under the plain name.
  const slash = file.lastIndexOf('/') + 1;
  const src = `/images/${file.slice(0, slash)}(?:[0-9a-f]+-)?${file.slice(slash)}\\.svg$`;
  await expect(icon).toHaveCount(1);
  await expect(icon).toHaveAttribute('src', new RegExp(src));
  await expect(icon).toHaveAttribute('alt', alt);
  expect(await loaded(icon), `${file} did not load`).toBe(true);
}

/**
 * Checks Gallery's two loading icons: the full-page one and the label card's "Loading imagery..." notice (#6244).
 * @param {import('@playwright/test').Page} page - Gallery.
 * @param {string} file - As for expectIcon.
 * @returns {Promise<void>}
 */
async function expectLoaders(page, file) {
  await expectIcon(page.locator('#loading-animation img'), file, /^Loading/);
  await expectIcon(page.locator('.label-detail__pano-loading img'), file, '');
}

for (const s of SEASONS) {
  test(`?season=${s.season} serves its navbar logo and loading icons`, async ({page, context}) => {
    await openWithSeason(page, context, s.season);
    const logo = page.locator('#navbar-brand img');
    await expect(logo).toHaveAttribute('src', new RegExp(`/seasonal/(?:[0-9a-f]+-)?${s.navbar}\\.svg$`));
    await expect(logo).toHaveAttribute('alt', 'Project Sidewalk Logo');
    expect(await loaded(logo), `${s.navbar} did not load`).toBe(true);
    await expectLoaders(page, s.loader);
  });
}

test('outside every season the plain loading icons are served', async ({page, context}) => {
  await openWithSeason(page, context, 'none');
  await expectLoaders(page, 'loader');
});

// The least space allowed between the heading's glyphs and the loading icon's box. The CSS leaves 8px plus whatever
// the line box adds, about 9px.
const MIN_HEADING_GAP_PX = 6;

/**
 * Where the start-up overlay's heading and icon slot sit. The heading is measured by its glyphs, which can spill out of a
 * paragraph whose line-height is too small, and the icon by its image box, which no season's art can paint outside.
 * @param {import('@playwright/test').Page} page - A page with its overlay up.
 * @returns {Promise<{left: number, right: number, top: number, bottom: number, lines: number, iconTop: number,
 *   slotCenter: number}>} Positions in px, and how many lines the heading takes.
 */
async function headingBox(page) {
  return page.evaluate(async () => {
    await document.fonts.ready;
    const glyphs = document.createRange();
    glyphs.selectNodeContents(document.querySelector('#loading-animation .loading-text'));
    const {left, right, top, bottom} = glyphs.getBoundingClientRect();
    const slot = document.querySelector('#loading-animation .ps-loading-logo');
    const {left: slotLeft, right: slotRight} = slot.getBoundingClientRect();
    return {left, right, top, bottom, lines: glyphs.getClientRects().length,
      iconTop: slot.querySelector('img').getBoundingClientRect().top, slotCenter: (slotLeft + slotRight) / 2};
  });
}

/**
 * Replaces the heading, which the server picks at random.
 * @param {import('@playwright/test').Page} page - A page with its overlay up.
 * @param {string} text - The heading to show.
 * @returns {Promise<void>}
 */
async function setHeading(page, text) {
  await page.evaluate((heading) => {
    document.querySelector('#loading-animation .loading-text').textContent = heading;
  }, text);
}

/**
 * Every heading the server can pick, in every language, read from the backend's message files.
 * @returns {string[]} The headings.
 */
function allHeadings() {
  const dir = path.join(__dirname, '../../conf/messages');
  return fs.readdirSync(dir).filter((file) => file.startsWith('messages.')).flatMap((file) => {
    const lines = fs.readFileSync(path.join(dir, file), 'utf8').matchAll(/^loading\.headline\.\S+ = (.+)$/gm);
    return [...lines].map((match) => match[1].replaceAll('\'\'', '\''));
  });
}

/**
 * Registers the check that a page's start-up heading sits centered over its loading icon, clear of it, and that its
 * pano notice is seasonal.
 * @param {string} path - The page.
 * @param {{width: number, height: number}} viewport - The viewport to check it in.
 * @param {number} lines - How many lines the heading should take there.
 */
function testHeading(path, viewport, lines) {
  test(`${path} at ${viewport.width}x${viewport.height}: the heading sits over the icon, clear of it`, async ({page}) => {
    await page.setViewportSize(viewport);
    await page.goto(`${path}?season=halloween`);
    await setHeading(page, 'Touring the neighborhood...');

    const box = await headingBox(page);
    // Soft, so a heading that is both too close and too wide says so in one run.
    expect.soft(box.iconTop - box.bottom, 'px between the heading and the icon')
      .toBeGreaterThanOrEqual(MIN_HEADING_GAP_PX);
    expect.soft(Math.abs((box.left + box.right) / 2 - box.slotCenter), 'px the heading is off the icon\'s center')
      .toBeLessThanOrEqual(1);
    expect.soft(box.lines, 'lines in the heading').toBe(lines);
    expect.soft(box.left, 'heading\'s left edge').toBeGreaterThanOrEqual(0);
    expect.soft(box.right, 'heading\'s right edge').toBeLessThanOrEqual(viewport.width);

    await expectIcon(page.locator('#svv-pano-loading img'), 'seasonal/loader-halloween', '');
  });
}

test.describe('loader layout, without scripts', () => {
  test.use({javaScriptEnabled: false, account: 'anonymous'});

  testHeading('/validate', {width: 1280, height: 600}, 1);
  // Narrower than the message at its desktop size, so only its width cap keeps it on screen.
  testHeading('/validate', {width: 390, height: 700}, 2);

  for (const path of ['/labelMap', '/accessScore']) {
    test(`${path}: the card shown while labels load has the season's icon`, async ({page}) => {
      await page.goto(`${path}?season=halloween`);
      await expectIcon(page.locator('#labelmap-loading-card img'), 'seasonal/loader-halloween', '');
    });
  }

  // A review list (#5444) is the shortest Gallery page, with no sidebar to hold the footer down.
  for (const query of ['?', '?labelIds=1,2,3&']) {
    for (const [width, height] of [[1440, 900], [1280, 600], [800, 1000], [390, 844], [667, 375], [320, 568]]) {
      test(`/gallery${query} at ${width}x${height}: the loader is clear of the strip and the footer`, async ({page}) => {
        await page.setViewportSize({width, height});
        await page.goto(`/gallery${query}season=halloween`);
        const headings = allHeadings();
        expect(headings).toContain(await page.locator('#loading-animation .loading-text').textContent());
        const [footerTop, stripBottom, sidebarRight] = await page.evaluate(() => [
          (document.querySelector('#gallery-footer') ?? document.querySelector('footer')).getBoundingClientRect().top,
          // On a phone the sidebar is a row above the cards, so there it counts as a strip.
          document.querySelector(window.innerWidth > 768 ? '.gallery-list-bar' : '.gallery-list-bar, .sidebar')
            ?.getBoundingClientRect().bottom ?? 0,
          window.innerWidth > 768 ? document.querySelector('.sidebar')?.getBoundingClientRect().right ?? 0 : 0,
        ]);
        const cardsCenter = (sidebarRight + width) / 2;
        const iconBottom = () => page.locator('#loading-animation img')
          .evaluate((img) => img.getBoundingClientRect().bottom);
        // The smallest phone wraps the most of them, so only it goes through them all.
        const longest = headings.toSorted((a, b) => b.length - a.length)[0];
        for (const heading of width === 320 ? headings : [longest]) {
          await setHeading(page, heading);
          const box = await headingBox(page);
          expect.soft(box.lines, heading).toBeLessThanOrEqual(2);
          expect.soft(box.iconTop - box.bottom, heading).toBeGreaterThanOrEqual(MIN_HEADING_GAP_PX);
          expect.soft(box.top, heading).toBeGreaterThanOrEqual(stripBottom);
          expect.soft(Math.abs(box.slotCenter - cardsCenter), heading).toBeLessThanOrEqual(1);
          expect.soft(box.left, heading).toBeGreaterThanOrEqual(sidebarRight);
          expect.soft(await iconBottom(), heading).toBeLessThanOrEqual(footerTop);
        }
        await expect(page.locator('.page-control')).toBeHidden();

        // Once a short page of cards is in, the paging buttons follow it rather than floating down the window.
        const gap = await page.evaluate(() => {
          document.getElementById('page-number').textContent = '1';
          const gallery = document.getElementById('gallery').getBoundingClientRect();
          return document.querySelector('.page-control').getBoundingClientRect().top - gallery.bottom;
        });
        expect(gap).toBeLessThanOrEqual(1);
      });
    }
  }

  test.describe('on a phone', () => {
    test.use(PHONE_DEVICE);

    testHeading('/mobile', {width: 390, height: 844}, 1);
    testHeading('/mobile', {width: 667, height: 375}, 1);

    test('every heading in every language takes at most two lines on a small phone', async ({page}) => {
      await page.setViewportSize({width: 320, height: 568});
      await page.goto('/mobile');
      const headings = allHeadings();
      expect(headings).toContain(await page.locator('#loading-animation .loading-text').textContent());
      for (const heading of headings) {
        await setHeading(page, heading);
        const box = await headingBox(page);
        expect.soft(box.lines, heading).toBeLessThanOrEqual(2);
        expect.soft(box.left, heading).toBeGreaterThanOrEqual(0);
        expect.soft(box.right, heading).toBeLessThanOrEqual(320);
        expect.soft(box.iconTop - box.bottom, heading).toBeGreaterThanOrEqual(MIN_HEADING_GAP_PX);
      }
    });

    test('a failed start keeps its title on a small landscape screen', async ({page}) => {
      await page.setViewportSize({width: 568, height: 320});
      await page.goto('/mobile?season=halloween');
      // What pageSession.js does when the session request fails, in German, whose message is the longest.
      const locale = JSON.parse(fs.readFileSync(path.join(__dirname, '../../public/locales/de/common.json'), 'utf8'));
      await page.evaluate(({title, body}) => {
        const overlay = document.getElementById('page-loading');
        overlay.classList.add('page-loading--failed');
        overlay.querySelector('.loading-text').textContent = title;
        overlay.querySelector('.loading-sub-text').textContent = body;
      }, locale['session-load-failed']);
      await expect(page.locator('#loading-animation .loading-failed-icon')).toBeVisible();
      expect((await headingBox(page)).top, 'title\'s top edge').toBeGreaterThanOrEqual(0);
      await expect(page.locator('#loading-animation .ps-loading-logo')).toBeHidden();
    });
  });
});

// The horizontal logo's size in the seasonal art's user units (build_web_assets.py's W and H): the navbar files draw
// it at the origin and pad around it, so the logo's box inside a file follows from its viewBox.
const LOGO_W = 797.318;
const LOGO_H = 207.581;

/**
 * @param {string} svg - An SVG document's text.
 * @returns {number[]} Its root viewBox as [x, y, width, height].
 */
function viewBoxOf(svg) {
  const match = svg.match(/<svg[^>]*\sviewBox="([^"]+)"/);
  expect(match, 'the SVG has no viewBox').not.toBeNull();
  return match[1].trim().split(/[\s,]+/).map(Number);
}

// How far a logo edge may sit from the plain logo's, in px. Unmodified art strays at most 0.21px (the PNG's aspect
// differs slightly from the SVG's), while a pad left out of main.css moves an edge at least 0.36px: at 28px the 12-unit
// bottom pad moves the centred box 0.81px and the 4 units added on the left 0.54px; the tightest case is the 40px rule
// alone losing its bottom pad, 0.36px, since the 28px rule's still applies underneath.
const WORDMARK_TOLERANCE_PX = 0.3;

// main.css drops the seasonal art this far in the tall landing bar so a hat's tip isn't clipped, leaving 2.5px below
// the logo for the sleigh runner's 1.8px. Expected rather than read back from the computed style, so a changed nudge,
// which could crop the runner or a hat again, fails here until it is checked and this number is updated with it.
const TALL_NUDGE_PX = 2;

/**
 * Where the navbar image puts the logo, in the standard bar or the landing page's tall one. Unpadded for the plain PNG;
 * for seasonal art, the padding is taken off using the served file's viewBox, so the art and main.css's margins can't
 * drift apart unnoticed, and so is the tall bar's expected nudge, TALL_NUDGE_PX.
 * @param {import('@playwright/test').Page} page - A page opened with openWithSeason.
 * @param {boolean} tall - Whether to measure in the tall landing bar, switched on by adding its class.
 * @returns {Promise<{x: number, y: number, right: number, bottom: number}>} The logo's edges in px.
 */
async function logoBox(page, tall) {
  // The bar and the logo both ease between heights; measure where they end up, not mid-transition.
  await page.addStyleTag({content: '#header, #navbar-brand img { transition: none !important; }'});
  if (tall) await page.evaluate(() => document.getElementById('header').classList.add('header--tall'));
  const img = page.locator('#navbar-brand img');
  const box = await img.boundingBox();
  const src = await img.evaluate((el) => el.currentSrc);
  if (!src.endsWith('.svg')) return {x: box.x, y: box.y, right: box.x + box.width, bottom: box.y + box.height};
  const [vbX, vbY, vbW] = viewBoxOf(await (await page.request.get(src)).text());
  const scale = box.width / vbW;
  const x = box.x - vbX * scale;
  const y = box.y - (tall ? TALL_NUDGE_PX : 0) - vbY * scale;
  return {x, y, right: x + LOGO_W * scale, bottom: y + LOGO_H * scale};
}

for (const tall of [false, true]) {
  const bar = tall ? 'the tall landing bar' : 'the standard bar';
  test(`in ${bar} the seasonal navbar art puts the wordmark where the plain logo does`, async ({page, context}) => {
    await openWithSeason(page, context, 'none');
    await expect(page.locator('#navbar-brand img')).not.toHaveClass(/navbar-logo--seasonal/);
    const plain = await logoBox(page, tall);

    await openWithSeason(page, context, 'christmas-eve');
    await expect(page.locator('#navbar-brand img')).toHaveClass(/navbar-logo--seasonal/);
    const seasonal = await logoBox(page, tall);

    const drift = Object.fromEntries(Object.keys(plain).map((edge) => [edge, Math.abs(seasonal[edge] - plain[edge])]));
    const off = Object.fromEntries(Object.entries(drift)
      // Written so a NaN edge counts as off rather than slipping through.
      .filter(([, px]) => !(px <= WORDMARK_TOLERANCE_PX))
      .map(([edge, px]) => [edge, Number(px.toFixed(2))]));
    expect(off, 'logo edges that moved from the plain logo\'s, in px').toEqual({});
  });
}

// Rasterising at this many pixels per unit puts the tolerance below at 2px, so anti-aliasing can't trip it.
const PX_PER_UNIT = 4;
// How far a mark may stray past the viewBox, in units: 0.5 is 0.07px at the 28px navbar size, under a pixel's fringe.
const CROP_TOLERANCE = 0.5;
// How far out to look past each edge, in units; well beyond anything the art draws.
const SCAN_MARGIN = 60;

const SEASONAL_DIR = path.join(__dirname, '../../public/images/seasonal');

// Read from disk rather than through the app, so a new season's file is covered without listing it here.
for (const file of fs.readdirSync(SEASONAL_DIR).filter((f) => /^navbar-.*\.svg$/.test(f)).sort()) {
  test(`${file} paints nothing outside its own viewBox`, async ({page}) => {
    const svg = fs.readFileSync(path.join(SEASONAL_DIR, file), 'utf8');
    const [x, y, w, h] = viewBoxOf(svg);
    const wide = [x - SCAN_MARGIN, y - SCAN_MARGIN, w + 2 * SCAN_MARGIN, h + 2 * SCAN_MARGIN];
    // Widen the canvas so marks past the edge are drawn rather than clipped, and stop the Lunar New Year sway (its
    // painted bounds are the same at both ends of the swing).
    const widened = svg
      .replace(/(<svg[^>]*\s)viewBox="[^"]+"/,
        `$1viewBox="${wide.join(' ')}" width="${wide[2] * PX_PER_UNIT}" height="${wide[3] * PX_PER_UNIT}"`)
      .replace(/animation:[^;}]+/g, 'animation:none');

    const overflow = await page.evaluate(async ({widened, wide, inner, pxPerUnit}) => {
      const img = new Image();
      img.src = `data:image/svg+xml;base64,${btoa(unescape(encodeURIComponent(widened)))}`;
      await img.decode();
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil(wide[2] * pxPerUnit);
      canvas.height = Math.ceil(wide[3] * pxPerUnit);
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      const alpha = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      // The viewBox's own rectangle in canvas pixels; only the band outside it is scanned.
      const left = (inner[0] - wide[0]) * pxPerUnit;
      const top = (inner[1] - wide[1]) * pxPerUnit;
      const right = left + inner[2] * pxPerUnit;
      const bottom = top + inner[3] * pxPerUnit;
      const over = {left: 0, top: 0, right: 0, bottom: 0};
      for (let j = 0; j < canvas.height; j++) {
        const insideRows = j >= top && j < bottom;
        for (let i = 0; i < canvas.width; i++) {
          if (insideRows && i >= left && i < right) {
            i = Math.ceil(right) - 1;
            continue;
          }
          if (alpha[(j * canvas.width + i) * 4 + 3] <= 8) continue;
          over.left = Math.max(over.left, (left - i) / pxPerUnit);
          over.top = Math.max(over.top, (top - j) / pxPerUnit);
          over.right = Math.max(over.right, (i + 1 - right) / pxPerUnit);
          over.bottom = Math.max(over.bottom, (j + 1 - bottom) / pxPerUnit);
        }
      }
      return over;
    }, {widened, wide, inner: [x, y, w, h], pxPerUnit: PX_PER_UNIT});

    // Every edge at once, so a failure names all the cropped edges and by how many units.
    const cropped = Object.fromEntries(Object.entries(overflow)
      .filter(([, units]) => units > CROP_TOLERANCE)
      .map(([edge, units]) => [edge, Number(units.toFixed(2))]));
    expect(cropped, `${file} paints past its viewBox (units per edge)`).toEqual({});
  });
}
