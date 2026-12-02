/**
 * Explore's pano toasts wait out a pop-up (#6072). A street handed over on the step that finishes a mission announces
 * itself ("this street has newer imagery") in the same moment the mission-complete card opens, and a toast draws
 * above every pop-up, so unless it waits it sits on the card.
 *
 * Which street ends a mission is down to where its distance falls, so the spec sets the moment up in the page: every
 * street is made a re-audit, streets are finished as walking them would until the mission's distance is covered, and
 * the labeler is switched onto an unwalked one, raising its toast. The next landing notices the mission is done.
 */
const {test, expect, stubMapbox, waitForAppReady} = require('./fixtures');

test('the re-audit toast waits out the mission-complete card and shows once it closes', async ({page, context,
  consoleErrors}) => {
  await stubMapbox(context);
  await context.route(/\/tasks\?regionId=/, async (route) => {
    const response = await route.fetch();
    const tasks = await response.json();
    for (const feature of tasks.features) feature.properties.needs_reaudit = true;
    await route.fulfill({response, json: tasks});
  });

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

  // Cover the mission's distance with streets other than the one the labeler will be switched onto.
  const handedOver = await page.evaluate(() => {
    const {taskContainer, missionContainer} = window.svl;
    const mission = missionContainer.getCurrentMission();
    const current = taskContainer.getCurrentTask();
    const open = () => taskContainer.getTasks().filter((task) => !task.isComplete() && task !== current);
    const next = open()[0];
    for (const task of open()) {
      if (missionContainer.getMissionCompletionRate(mission) > 0.999) break;
      if (task === next) continue;
      taskContainer.endTask(task);
      mission.pushATaskToTheRoute(task);
    }
    return {
      id: next?.getStreetEdgeId() ?? null,
      done: missionContainer.getMissionCompletionRate(mission) > 0.999,
    };
  });
  test.skip(handedOver.id === null || !handedOver.done, 'the neighborhood is too short to finish a mission in');

  // An anonymous labeler who has walked far enough is asked to sign up, which holds the tool until answered.
  const signUpPrompt = page.locator('#pop-up-message-cancel-button');
  if (await signUpPrompt.isVisible()) await signUpPrompt.click();
  // Toasts from the mission's start would stand in front of the one under test.
  for (const close of await page.locator('.ps-toast__close').all()) await close.click();
  await expect(page.locator('.ps-toast')).toHaveCount(0);

  const reauditToast = page.locator('.ps-toast', {hasText: 'This street has newer imagery'});
  await page.evaluate((id) => {
    const {taskContainer} = window.svl;
    taskContainer.setCurrentTask(taskContainer.getTasks().find((task) => task.getStreetEdgeId() === id));
  }, handedOver.id);
  await expect(reauditToast).toBeVisible();

  const card = page.locator('#modal-mission-complete-foreground');
  await page.evaluate(() => window.svl.navigationService.moveForward());
  await expect(card).toBeVisible();
  await expect(reauditToast).toHaveCount(0);

  await page.locator('#modal-mission-complete-close-button-primary').click();
  await expect(card).toBeHidden();
  // Past 100 m, the same move also brought up a first-mission tip, which holds the toast back in its turn.
  const tip = page.locator('#pop-up-message-button-holder button');
  if (await tip.isVisible()) {
    await expect(reauditToast).toHaveCount(0);
    await tip.click();
  }
  await expect(reauditToast).toBeVisible();

  expect(consoleErrors).toEqual([]);
});
