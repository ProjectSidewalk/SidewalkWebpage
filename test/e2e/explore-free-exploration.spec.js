/**
 * Free exploration's ways out of a pano with no links (#5968). The Maps stub answers every pano with no links and mints
 * one wherever a location search asks, so any drop-in lands link-less and a step down the street always finds a pano.
 */
const {test, expect, stubMapbox, waitForAppReady, metersBetween, openStreetSegment} = require('./fixtures');

test.use({account: 'anonymous'});

test('a free-exploration pano with no links offers an arrow each way down the street', async ({page, context,
  consoleErrors}) => {
  await stubMapbox(context);

  // Inside a street's first segment, so the drop-in resolves to that street and not one it meets; a segment of 60 m
  // or more, so a 10 m step from its middle is plainly one step and not a jump to its end.
  const coords = await openStreetSegment(page.request, 60);
  const lng = (coords[0][0] + coords[1][0]) / 2;
  const lat = (coords[0][1] + coords[1][1]) / 2;

  await page.goto(`/explore?lat=${lat.toFixed(6)}&lng=${lng.toFixed(6)}`);
  await waitForAppReady(page);
  await page.locator('#page-loading').waitFor({state: 'hidden'});

  const currentPano = () => page.evaluate(() => window.svl.panoManager.getPanoId());
  const links = await page.evaluate(() => window.svl.panoManager.panoViewer.getLinkedPanos());
  test.skip(links.length > 0, 'this city\'s imagery is not Google\'s, so the stub did not make the pano link-less');
  const startPano = await currentPano();

  // A first-time labeler's start pop-up holds walking, and the arrows with it, until it is closed.
  await page.locator('#pop-up-message-button-holder button').click();

  const arrows = page.locator('#nav-arrows-container image.street-walk-arrow');
  await expect(page.locator('#nav-arrows-container image')).toHaveCount(2);
  await expect(arrows).toHaveCount(2);

  // Toward the street's start: the way the mission walk never goes. One step from where they stand, so nearer the
  // start than before but nowhere near it yet.
  const position = () => page.evaluate(() => window.svl.panoManager.getPosition());
  const metersFromStart = ({lat: atLat, lng: atLng}) => metersBetween([atLng, atLat], coords[0]);
  const before = metersFromStart(await position());
  await arrows.and(page.locator('[toward="start"]')).click();
  await expect.poll(currentPano, 'the arrow toward the street\'s start did not move the labeler').not.toBe(startPano);
  const after = metersFromStart(await position());
  expect(after).toBeLessThan(before);
  expect(after).toBeGreaterThan(before - 20);

  expect(consoleErrors).toEqual([]);
});
