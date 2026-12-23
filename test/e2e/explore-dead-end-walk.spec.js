/**
 * A mission street walked by spacebar in the browser, where one drive's panos stand at both ends and link straight
 * across the middle (#6096). With nothing in between, more goes unseen than a finished street may leave: the road
 * carries on past its end, so a spacebar that took the links there would step back and forth across the end for good.
 * With another drive's panos in between, taking the link would skip them and leave the same street unfinishable.
 *
 * The Maps stub serves the street's imagery as laid out here. test/js/exploreDeadEndWalk.test.js walks the same
 * shapes of street against the modules alone.
 */
const {test, expect, stubMapbox, waitForAppReady, metersBetween, openStreet, scriptStreetImagery} =
  require('./fixtures');

test.use({account: 'anonymous'});

// Where the panos stand, in meters in from each end of the street, SPACING_M apart. Two stand beyond it, on the road
// it leads into, and none stands on its end point, where "ahead" has no direction.
const SPACING_M = 10;
const FROM_END_M = [-17, -7, 3, 13, 23];
// Long enough that the stretch with no imagery is more than a finished street may leave unseen.
const MIN_STREET_M = 120;
// Short enough to walk pano by pano within a test's time limit.
const MAX_STREET_M = 200;

/**
 * @param {number[][]} coords - A line's [lng, lat] vertices.
 * @returns {number} Its length in meters.
 */
function lengthOf(coords) {
  return coords.slice(1).reduce((sum, point, i) => sum + metersBetween(coords[i], point), 0);
}

/**
 * @param {number[][]} coords - A line's [lng, lat] vertices.
 * @param {number} meters - How far along it; before its start or past its end, the line carries straight on.
 * @returns {number[]} The [lng, lat] point there.
 */
function pointAlong(coords, meters) {
  let left = meters;
  for (let i = 1; i < coords.length; i++) {
    const segment = metersBetween(coords[i - 1], coords[i]);
    if (segment > 0 && (left <= segment || i === coords.length - 1)) {
      return [0, 1].map((axis) => coords[i - 1][axis] + ((coords[i][axis] - coords[i - 1][axis]) * left) / segment);
    }
    left -= segment;
  }
  return coords.at(-1);
}

/**
 * @param {number[]} from - A [lng, lat] point.
 * @param {number[]} to - Another.
 * @returns {number} The compass heading from one to the other, in degrees.
 */
function headingBetween([lng1, lat1], [lng2, lat2]) {
  const east = (lng2 - lng1) * Math.cos((lat1 * Math.PI) / 180);
  return ((Math.atan2(east, lat2 - lat1) * 180) / Math.PI + 360) % 360;
}

/**
 * One drive's panos along a street, each linked to the next one along.
 * @param {number[][]} coords - The street's [lng, lat] vertices.
 * @param {string} name - What the drive's pano ids start with.
 * @param {number[]} along - Where its panos stand, in meters down the street.
 * @returns {object[]} The panos in that order, as scriptStreetImagery takes them.
 */
function driveAlong(coords, name, along) {
  const points = along.map((m) => pointAlong(coords, m));
  return points.map(([lng, lat], i) => ({
    pano: `${name}-${i}`,
    lat,
    lng,
    links: [i - 1, i + 1].filter((j) => j >= 0 && j < points.length)
      .map((j) => ({pano: `${name}-${j}`, heading: headingBetween(points[i], points[j])})),
  }));
}

/**
 * The drive at both ends of a street: its two panos either side of the middle link across it, as Street View links
 * the nearest panos of one drive.
 * @param {number[][]} coords - The street's [lng, lat] vertices.
 * @returns {object[]} Its panos in order along the street.
 */
function endsDrive(coords) {
  const length = lengthOf(coords);
  return driveAlong(coords, 'ends-drive', [...FROM_END_M, ...FROM_END_M.map((m) => length - m).reverse()]);
}

/**
 * @param {number} length - A street's length in meters.
 * @returns {number[]} Every SPACING_M down the middle of it, clear of the ends' panos.
 */
function alongTheMiddle(length) {
  const first = FROM_END_M.at(-1) + SPACING_M;
  const along = [];
  for (let m = first; m <= length - first; m += SPACING_M) along.push(m);
  return along;
}

/**
 * Walks to a mission on a street with the given imagery, and returns what a test drives and reads it with.
 * @param {import('@playwright/test').Page} page - The test's page.
 * @param {import('@playwright/test').BrowserContext} context - Its context.
 * @param {(coords: number[][]) => {panos: object[], emptyAreas?: object[]}} layOut - Lays the street's imagery out.
 * @returns {Promise<object>} The street, its panos, the missing-imagery reports sent, and the walk's helpers.
 */
async function startMissionOn(page, context, layOut) {
  await stubMapbox(context);

  // A new labeler lands in the tutorial; skipping it is the app's own way to a mission.
  await page.goto('/explore');
  await waitForAppReady(page);
  const missionLoaded = page.waitForResponse(async (r) => new URL(r.url()).pathname === '/explore/session'
    && r.ok() && (await r.json()).mission?.mission_type !== 'auditOnboarding');
  await page.locator('#tutorial-intro-skip').click();
  await missionLoaded;

  const street = await openStreet(page.request, MIN_STREET_M, MAX_STREET_M);
  const imagery = layOut(street.coords);
  await scriptStreetImagery(context, imagery);
  // Answered here, so a walk leaves no missing-imagery report on a real street in the developer's database.
  const reported = [];
  await context.route('**/explore/nostreetview', (route) => {
    const streetEdgeId = route.request().postDataJSON().audit_task.street_edge_id;
    reported.push(streetEdgeId);
    return route.fulfill({json: {success: streetEdgeId}});
  });

  await page.goto(`/explore?streetEdgeId=${street.streetEdgeId}`);
  await waitForAppReady(page);
  await page.locator('#page-loading').waitFor({state: 'hidden'});

  const currentPano = () => page.evaluate(() => window.svl.panoManager.getPanoId());
  const currentStreet = () => page.evaluate(() => window.svl.taskContainer.getCurrentTask().getStreetEdgeId());
  const startPano = await currentPano();
  test.skip(!imagery.panos.some((pano) => pano.pano === startPano),
    'this city\'s imagery is not Google\'s, so the stub did not serve the street');
  expect(await currentStreet()).toBe(street.streetEdgeId);

  // A first mission opens with two pop-ups, and each holds the keyboard until it is closed.
  await page.locator('.mission-start-tutorial-done-btn').click();
  await page.locator('#pop-up-message-button-holder button').click();

  // Walking raises more, topmost first: a one-time survey, the summary of a finished mission, a first-timer's tip.
  const closePopUps = async () => {
    for (const selector of ['#survey-skip-button', '#modal-mission-complete-close-button-primary',
      '#pop-up-message-button-holder button']) {
      const button = page.locator(selector);
      if (await button.isVisible()) await button.click();
    }
  };
  /**
   * Presses the spacebar until `arrived` holds. A press is sent only when the app would take the step, since one
   * during a move or behind a pop-up is ignored.
   * @param {() => Promise<boolean>} arrived - Whether the walk has got where it was going.
   * @param {string} message - What to report if it never does.
   * @returns {Promise<void>}
   */
  const pressSpaceUntil = async (arrived, message) => {
    await expect(async () => {
      if (await arrived()) return;
      await closePopUps();
      if (await page.evaluate(() => window.svl.navigationService.canWalk())) await page.keyboard.press('Space');
      await expect.poll(arrived, {timeout: 2000}).toBe(true);
    }, message).toPass({timeout: 20000});
  };
  /**
   * @param {string[]} panoIds - The panos to step to by spacebar, in order.
   * @returns {Promise<void>}
   */
  const walkTo = async (panoIds) => {
    for (const nextPano of panoIds) {
      await pressSpaceUntil(async () => await currentPano() === nextPano, `the spacebar did not step to ${nextPano}`);
    }
  };

  return {street, imagery, reported, startPano, currentStreet, pressSpaceUntil, walkTo};
}

/**
 * The ends drive's panos a walk passes on the street, in walk order: it goes whichever way the task was handed out.
 * @param {object[]} ends - endsDrive()'s panos.
 * @param {string} startPano - The pano the walk opened on.
 * @returns {{near: string[], far: string[], beyond: string}} Pano ids on the street before the middle and after it,
 *   and the first one past its far end.
 */
function endsInWalkOrder(ends, startPano) {
  const ids = ends.map((pano) => pano.pano);
  const firstOnStreet = FROM_END_M.findIndex((m) => m >= 0);
  const inWalkOrder = startPano === ids[firstOnStreet] ? ids : [...ids].reverse();
  expect(startPano).toBe(inWalkOrder[firstOnStreet]);
  return {
    near: inWalkOrder.slice(firstOnStreet, FROM_END_M.length),
    far: inWalkOrder.slice(FROM_END_M.length, ids.length - firstOnStreet),
    beyond: inWalkOrder[ids.length - firstOnStreet],
  };
}

test('the spacebar walks a street with an unreachable gap to its end, then gives it up and moves on', async ({page,
  context, consoleErrors}) => {
  let ends;
  const {street, reported, startPano, currentStreet, pressSpaceUntil, walkTo} = await startMissionOn(page, context,
    (coords) => {
      ends = endsDrive(coords);
      // No imagery down the middle: a search there that reaches neither end's panos finds nothing.
      const emptyAreas = alongTheMiddle(lengthOf(coords)).map((m) => pointAlong(coords, m))
        .map(([lng, lat]) => ({lat, lng, radius: SPACING_M * 1.5}));
      return {panos: ends, emptyAreas};
    });
  const {near, far, beyond} = endsInWalkOrder(ends, startPano);

  // The link off the street's last pano still gets a little further down it, so the walk takes that step too.
  await walkTo([...near.slice(1), ...far, beyond]);

  // Just past the street's end: it can't end with the gap unseen, and no step from here gets any further.
  await expect.poll(() => page.evaluate(() => window.svl.streetProgress.isAtDeadEnd())).toBe(true);
  await expect(page.locator('#nav-arrows-container image.route-forward-arrow')).toHaveCount(1);
  expect(await currentStreet()).toBe(street.streetEdgeId);
  expect(reported).toEqual([]);

  await pressSpaceUntil(async () => await currentStreet() !== street.streetEdgeId,
    'the spacebar at the dead end did not move the labeler to another street');
  expect(reported).toEqual([street.streetEdgeId]);

  // The app logs a street it gives up as an error, on purpose.
  expect(consoleErrors.filter((error) => !error.includes('Imagery missing for a large portion of street')))
    .toEqual([]);
});

test('the spacebar skips a link that hops over another drive\'s panos, and walks them to a finished street',
  async ({page, context, consoleErrors}) => {
    // Every pano of the street is a step, and the app holds each step for a beat.
    test.slow();
    let ends;
    let middle;
    const {street, reported, startPano, currentStreet, pressSpaceUntil, walkTo} = await startMissionOn(page, context,
      (coords) => {
        ends = endsDrive(coords);
        // Street View links some panos to two far ones, and the pano a street opens on can have a far link too.
        const first = FROM_END_M.findIndex((m) => m >= 0);
        const last = FROM_END_M.length - 1;
        const mirror = (i) => ends.length - 1 - i;
        for (const [from, to] of [[first, mirror(first)], [last, mirror(last) + 1]]) {
          for (const [a, z] of [[from, to], [mirror(from), mirror(to)]]) {
            const heading = headingBetween([ends[a].lng, ends[a].lat], [ends[z].lng, ends[z].lat]);
            ends[a].links.push({pano: ends[z].pano, heading});
          }
        }
        middle = driveAlong(coords, 'middle-drive', alongTheMiddle(lengthOf(coords)));
        return {panos: [...ends, ...middle]};
      });
    const {near, far} = endsInWalkOrder(ends, startPano);
    const middleIds = middle.map((pano) => pano.pano);
    const middleInWalkOrder = near[0] === ends[FROM_END_M.findIndex((m) => m >= 0)].pano
      ? middleIds : [...middleIds].reverse();
    await page.evaluate(() => {
      window.walkedTask = window.svl.taskContainer.getCurrentTask();
    });

    const skippedLinks = () => page.evaluate(() => window.svl.streetProgress.skippedLinks());
    const arrowTo = (panoId) => page.locator(`#nav-arrows-container image[pano-id="${panoId}"]`);

    // The pano the street opened on links to the far end. No step led here, and the link has no arrow all the same.
    await expect.poll(skippedLinks).toEqual([far.at(-1)]);
    await expect(arrowTo(far.at(-1))).toHaveCount(0);

    await walkTo(near.slice(1));

    // Where the ends drive links across the middle, twice: neither link has an arrow, and the blue one is the walk's.
    await expect.poll(skippedLinks).toEqual([far[0], far[1]]);
    await expect(arrowTo(far[0])).toHaveCount(0);
    await expect(arrowTo(far[1])).toHaveCount(0);
    await expect(page.locator('#nav-arrows-container image.route-forward-arrow')).toHaveCount(1);

    await walkTo([...middleInWalkOrder, far[0]]);

    await pressSpaceUntil(async () => await currentStreet() !== street.streetEdgeId
      || await page.evaluate(() => window.svl.streetProgress.isLabelBeforeJumpArmed()),
    'the street did not end once it was walked');
    expect(await page.evaluate(() => window.walkedTask.isCoveredEnough())).toBe(true);
    expect(reported).toEqual([]);

    expect(consoleErrors).toEqual([]);
  });
