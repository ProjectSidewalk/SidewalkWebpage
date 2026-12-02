/**
 * The Explore minimap (#5429), and the one place CI runs MapLibre's worker on it, so a library bump that leaves the
 * map blank fails here. CI has no basemap archive, so everything on the canvas is drawn by the page itself.
 */
const {test, expect, stubMapbox, waitForAppReady, openStreetSegment} = require('./fixtures');

// Hides what is stacked over the map (fog, markers, buttons), so a screenshot holds only MapLibre's own canvas.
const ONLY_THE_MAP = '#minimap-holder > :not(#minimap), #minimap .maplibregl-marker { visibility: hidden !important; }';

/**
 * @param {import('@playwright/test').Page} page - A page showing the minimap.
 * @returns {Promise<number>} How many pixels in the middle of the map's canvas are not its background color. The
 *   middle only, since the canvas's border and rounded corners are not the map's drawing.
 */
async function pixelsDrawn(page) {
  const shot = await page.locator('#minimap canvas.maplibregl-canvas').screenshot({style: ONLY_THE_MAP});
  return page.evaluate(async (base64) => {
    const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], {type: 'image/png'}));
    const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d');
    context.drawImage(bitmap, 0, 0);
    const [width, height] = [Math.floor(bitmap.width / 2), Math.floor(bitmap.height / 2)];
    const {data} = context.getImageData(Math.floor(width / 2), Math.floor(height / 2), width, height);
    const counts = new Map();
    for (let i = 0; i < data.length; i += 4) {
      const color = (data[i] << 16) | (data[i + 1] << 8) | data[i + 2];
      counts.set(color, (counts.get(color) ?? 0) + 1);
    }
    return data.length / 4 - Math.max(...counts.values());
  }, shot.toString('base64'));
}

test('the minimap draws the streets, fits them on request, and returns to street level on a step', async ({page,
  context, consoleErrors}) => {
  await stubMapbox(context);

  // Mid-segment on an open street, so the drop-in lands a labeler in free exploration rather than the tutorial,
  // where the minimap's controls are switched off.
  const coords = await openStreetSegment(page.request, 60);
  const lng = (coords[0][0] + coords[1][0]) / 2;
  const lat = (coords[0][1] + coords[1][1]) / 2;
  await page.goto(`/explore?lat=${lat.toFixed(6)}&lng=${lng.toFixed(6)}`);
  await waitForAppReady(page);
  await page.locator('#page-loading').waitFor({state: 'hidden'});

  const currentPano = () => page.evaluate(() => window.svl.panoManager.getPanoId());
  const links = await page.evaluate(() => window.svl.panoManager.panoViewer.getLinkedPanos());
  test.skip(links.length > 0, 'this city\'s imagery is not Google\'s, so the stub did not make the pano link-less');

  // A first-time labeler's start pop-up holds walking, and their coach mark covers the map's buttons.
  await page.locator('#pop-up-message-button-holder button').click();
  await page.locator('#minimap-coach-dismiss').click();

  const holder = page.locator('#minimap-holder');
  await expect(holder, 'the minimap fell back to its can\'t-draw note').not.toHaveClass(/minimap-unavailable/);
  const box = await page.locator('#minimap canvas.maplibregl-canvas').boundingBox();
  expect(box.width * box.height, 'the map canvas has no area').toBeGreaterThan(0);
  // The labeler's street crosses the middle of the map, and MapLibre's worker cuts its line into tiles, so a worker
  // that never starts leaves the middle blank.
  await expect.poll(() => pixelsDrawn(page), 'MapLibre drew nothing over the map\'s background').toBeGreaterThan(0);

  const fit = page.locator('#minimap-zoom-fit');
  const streetLevelLabel = await fit.getAttribute('aria-label');
  await fit.click();
  await expect(holder).toHaveClass(/minimap-overview/);
  await expect(fit).not.toHaveAttribute('aria-label', streetLevelLabel);

  const startPano = await currentPano();
  await page.locator('#nav-arrows-container image.street-walk-arrow').first().click();
  await expect.poll(currentPano, 'the arrow did not move the labeler').not.toBe(startPano);
  await expect(holder, 'a step did not bring the minimap back to street level').not.toHaveClass(/minimap-overview/);
  await expect(fit).toHaveAttribute('aria-label', streetLevelLabel);

  expect(consoleErrors).toEqual([]);
});
