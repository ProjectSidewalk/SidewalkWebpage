/**
 * The mission-complete screen's neighborhood celebration (#6039): the mission that includes a neighborhood's last
 * unexplored street ends on a seal, the whole neighborhood on the map with that street called out, and confetti, and
 * nothing interrupts the labeler when the street itself ends.
 *
 * A neighborhood with one unexplored street left is not something a database can be counted on to hold, so the spec
 * makes one in the page: every street but the labeler's is marked explored by someone else (the client's only
 * signal, `priority` below 1). Streets are then finished through TaskContainer, as walking them would, until the
 * mission's distance is covered; the next landing is what notices the mission is done.
 */
const {test, expect, stubMapbox, waitForAppReady} = require('./fixtures');

test.use({account: 'anonymous'});

test('finishing a neighborhood\'s last unexplored street is celebrated when the mission ends', async ({page, context,
  consoleErrors}) => {
  await stubMapbox(context);

  // One street of the neighborhood is left unexplored, whatever the database says.
  let lastStreetId = null;
  const tasksUrl = /\/tasks\?regionId=/;
  await context.route(tasksUrl, async (route) => {
    const response = await route.fetch();
    const tasks = await response.json();
    for (const feature of tasks.features) feature.properties.priority = 0.5;
    const last = tasks.features.find((feature) => !feature.properties.completed);
    if (last) {
      last.properties.priority = 1;
      last.properties.completed_by_any_user = false;
      lastStreetId = last.properties.street_edge_id;
    }
    await route.fulfill({response, json: tasks});
  });

  await page.goto('/explore');
  await waitForAppReady(page);
  await page.locator('#page-loading').waitFor({state: 'hidden'});

  // A new user lands on the tutorial; its skip link goes straight to a neighborhood mission.
  await page.locator('#tutorial-intro-skip').click();
  await page.waitForFunction(() => window.svl?.taskContainer?.tasksLoaded() && !window.svl.config.isOnboarding);
  await page.locator('#page-loading').waitFor({state: 'hidden'});
  test.skip(lastStreetId === null, 'the neighborhood has no street this user has yet to walk');
  // Two things hold the tool at the start of a first mission: the label-type intro, then the start pop-up.
  await page.locator('.mission-start-tutorial-done-btn').click();
  const startPopUp = page.locator('#pop-up-message-button-holder button');
  if (await startPopUp.isVisible()) await startPopUp.click();

  // Finish every unexplored street, the stand-in last, then whatever more the mission's distance needs.
  const finished = await page.evaluate((lastId) => {
    const {taskContainer, missionContainer} = window.svl;
    const mission = missionContainer.getCurrentMission();
    const finish = (task) => {
      taskContainer.endTask(task);
      mission.pushATaskToTheRoute(task);
    };
    const open = () => taskContainer.getTasks().filter((task) => !task.isComplete());
    const last = open().find((task) => task.getStreetEdgeId() === lastId);
    open().filter((task) => task.getStreetPriority() === 1 && task !== last).forEach(finish);
    finish(last);
    for (const task of open()) {
      if (missionContainer.getMissionCompletionRate(mission) > 0.999) break;
      finish(task);
    }
    return {rate: missionContainer.getMissionCompletionRate(mission), left: open().length};
  }, lastStreetId);
  expect(finished.rate, 'the neighborhood is too short to finish a mission in').toBeGreaterThan(0.999);

  // The street's end shows nothing: the overlay that used to come up here is gone.
  const modal = page.locator('#modal-mission-complete-foreground');
  await expect(modal).toBeHidden();
  await expect(page.locator('#area-completion-overlay-wrapper')).toHaveCount(0);

  // An anonymous labeler who has walked far enough is asked to sign up, which holds the tool until answered.
  const signUpPrompt = page.locator('#pop-up-message-cancel-button');
  if (await signUpPrompt.isVisible()) await signUpPrompt.click();

  // The next landing is what notices the mission is done.
  await page.evaluate(() => window.svl.navigationService.moveForward());
  await expect(modal).toBeVisible();
  await expect(page.locator('#modal-mission-complete-seal')).toBeVisible();
  await expect(page.locator('#modal-mission-complete-badge')).toBeHidden();
  await expect(page.locator('#modal-mission-complete-legend-finishing')).toBeVisible();
  await expect(page.locator('.mission-complete__finishing-callout')).toBeVisible();
  await expect(page.locator('#modal-mission-complete-title')).not.toHaveText('');
  await expect(page.locator('#modal-region-progress-rate')).toHaveText('100%');

  await expect(page.locator('.mission-complete__finishing-callout')).toHaveText('The last street');

  // Nothing is left to explore here, so the primary button moves on to the neighborhood that most needs it.
  const primary = page.locator('#modal-mission-complete-close-button-primary');
  await expect(primary).toHaveText('Explore a new neighborhood');
  // The next page asks for tasks too, and the test could end while still rewriting that answer, which fails it.
  await context.unroute(tasksUrl);
  await Promise.all([page.waitForURL(/\/explore\?newRegion=true/), primary.click()]);

  expect(consoleErrors).toEqual([]);
});
