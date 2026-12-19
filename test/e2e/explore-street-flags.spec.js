/**
 * The mission flags standing in the street on the pano (#6212). A neighborhood mission's start flag is planted where
 * the labeler stood when it began, so a move along the street and a look back puts it in view, at its distance;
 * looking ahead again puts it behind the camera, where it hides. The flags never take a click: labeling under one has
 * to work.
 */
const {test, expect, stubMapbox, waitForAppReady} = require('./fixtures');

test.use({account: 'anonymous'});

test('the mission\'s start flag stands in the street behind the labeler after a move', async ({page, context,
  consoleErrors}) => {
  await stubMapbox(context);
  await page.goto('/explore');
  await waitForAppReady(page);
  await page.locator('#page-loading').waitFor({state: 'hidden'});

  // A new user lands on the tutorial; its skip link goes straight to a neighborhood mission.
  await page.locator('#tutorial-intro-skip').click();
  await page.waitForFunction(() => window.svl?.taskContainer?.tasksLoaded() && !window.svl.config.isOnboarding);
  await page.locator('#page-loading').waitFor({state: 'hidden'});
  // Two things hold the tool at the start of a first mission: the label-type intro, then the start pop-up.
  await page.locator('.mission-start-tutorial-done-btn').click();
  const startPopUp = page.locator('#pop-up-message-button-holder button');
  if (await startPopUp.isVisible()) await startPopUp.click();

  const layer = page.locator('#street-flag-layer');
  await expect(layer).toHaveCSS('pointer-events', 'none');

  // Step the labeler partway down the street toward its end. The Maps stub mints a pano wherever it is asked for one,
  // so this stands in for walking there.
  const moved = await page.evaluate(async () => {
    const {panoManager, taskContainer, missionContainer} = window.svl;
    const missionId = missionContainer.getCurrentMission().getProperty('missionId');
    const start = taskContainer.getTasks().map((task) => task.getMissionStart(missionId)).find(Boolean);
    if (!start) return false;
    const end = taskContainer.getCurrentTask().getEndCoordinate();
    const along = 0.5;
    await panoManager.setLocation({
      lat: start.lat + (end.lat - start.lat) * along, lng: start.lng + (end.lng - start.lng) * along,
    });
    return true;
  });
  test.skip(!moved, 'this mission recorded no start to plant a flag at');

  /** Turns the view to face the mission's start (or away from it), level and zoomed out. */
  const face = (away) => page.evaluate((turnAway) => {
    const {panoManager, taskContainer, missionContainer} = window.svl;
    const missionId = missionContainer.getCurrentMission().getProperty('missionId');
    const start = taskContainer.getTasks().map((task) => task.getMissionStart(missionId)).find(Boolean);
    const here = panoManager.getPosition();
    const rad = Math.PI / 180;
    const y = Math.sin((start.lng - here.lng) * rad) * Math.cos(start.lat * rad);
    const x = Math.cos(here.lat * rad) * Math.sin(start.lat * rad)
      - Math.sin(here.lat * rad) * Math.cos(start.lat * rad) * Math.cos((start.lng - here.lng) * rad);
    const bearing = Math.atan2(y, x) / rad;
    panoManager.setPov({heading: (bearing + (turnAway ? 180 : 0) + 360) % 360, pitch: 0, zoom: 1});
  }, away);

  const startFlag = layer.locator('.street-flag--start');
  await face(false);
  await expect(startFlag, 'facing the mission start did not show its flag').toBeVisible();
  await expect(startFlag.locator('.street-flag-distance')).not.toBeEmpty();
  await expect(startFlag).toHaveAttribute('aria-hidden', 'true');
  // The pole's foot is the point the flag is placed at: anything drawn under it would lift the flag off the ground.
  const footGap = await startFlag.evaluate((el) => {
    const svg = el.querySelector('.street-flag-svg').getBoundingClientRect();
    const layerTop = el.parentElement.getBoundingClientRect().top;
    return Math.abs(svg.bottom - layerTop - parseFloat(el.style.top));
  });
  expect(footGap, 'the pole\'s foot is not at the flag\'s ground point').toBeLessThan(1);

  await face(true);
  await expect(startFlag, 'the start flag still shows with the labeler facing away from it').toBeHidden();

  expect(consoleErrors).toEqual([]);
});
