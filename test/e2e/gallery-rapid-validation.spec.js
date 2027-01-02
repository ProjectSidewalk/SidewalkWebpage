/**
 * Gallery's rapid validation, `/gallery?rapidValidation=true` (#6242), where a vote swaps its card for the next one.
 *
 * What only a browser can say: that no other card moves, that the replacement's buttons show under a pointer that
 * hasn't moved, and what the keyboard does. The cards and the vote's answer are stubbed, so no vote is written and it
 * doesn't matter what the database holds.
 */
const {test, expect, loadAndSettle, serveAnyPano} = require('./fixtures');

const RAPID = {path: '/gallery?rapidValidation=true', loadingOverlay: true};
const PICTURE = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="720" height="480"><rect width="720" height="480" fill="gray"/></svg>',
)}`;

/**
 * @param {number} labelId
 * @returns {object} One entry of POST /label/labels: a curb ramp nobody has voted on.
 */
const entry = (labelId) => ({
  label: {
    label_id: labelId, label_type: 'CurbRamp', pano_id: `pano-${labelId}`, pano_source: 'gsv', region_id: 1,
    image_capture_date: '2024-05', severity: 1, description: null, tags: [], heading: 0, pitch: 0, zoom: 1,
    canvas_x: 360, canvas_y: 240, canvas_width: 720, canvas_height: 480, lat: 47.6, lng: -122.3,
    agree_count: 0, disagree_count: 0, unsure_count: 0, correct: null, user_validation: null, ai_validation: null,
    ai_generated: false, from_current_user: false, comments: [], backup_image_url: null,
  },
  cropUrl: null,
  cropMarker: null,
  gsvImageUrl: PICTURE,
});

/**
 * Opens rapid validation on labels 1 to `size`, with every vote answered here.
 * @param {import('@playwright/test').Page} page
 * @param {import('@playwright/test').BrowserContext} context
 * @param {Array<() => Promise<number>|number>} [answers] - The status of each vote in turn; 200 once they run out.
 * @param {number} [size]
 * @param {string} [path]
 * @returns {Promise<object[]>} The bodies of the votes and reasons sent, filled in as they are.
 */
async function openRapid(page, context, answers = [], size = 30, path = RAPID.path) {
  const votes = [];
  let served = false;
  await context.route('**/label/labels', (route) => {
    const labels = served ? [] : Array.from({length: size}, (_, i) => entry(i + 1));
    served = true;
    return route.fulfill({json: {labelsOfType: labels}});
  });
  await context.route('**/labelmap/validate', async (route) => {
    votes.push(route.request().postDataJSON());
    const status = await (answers.shift()?.() ?? 200);
    await route.fulfill({status, json: {status: status === 200 ? 'Success' : 'Error'}});
  });
  await context.route('**/labelmap/comment', async (route) => {
    votes.push(route.request().postDataJSON());
    await route.fulfill({json: {username: 'tester', comment_id: 1}});
  });
  await loadAndSettle(page, context, {...RAPID, path});
  await expect(cards(page)).toHaveCount(9);
  return votes;
}

const cards = (page) => page.locator('#image-card-container > .gallery-card');

const cardIds = (page) => cards(page).evaluateAll((els) => els.map((el) => el.id));

const boxes = (page) => cards(page).evaluateAll((els) => els.map((el) => {
  const {x, y, width, height} = el.getBoundingClientRect();
  return {x, y, width, height};
}));

/** The votes counted so far: agreed, disagreed, unsure. */
const counts = (page) => page.locator('.rapid-votes__count strong');

const voteButton = (page, slot, option) => cards(page).nth(slot).locator(`.gallery-card-${option}-button`);

test('a vote swaps only its own card, whose buttons then show without moving the pointer', async ({page, context,
  consoleErrors}) => {
  const votes = await openRapid(page, context);
  const idsBefore = await cardIds(page);
  await cards(page).nth(4).hover();
  const boxesBefore = await boxes(page); // Under the pointer, since hovering alone changes a card's height a little.

  await voteButton(page, 4, 'agree').click();

  await expect(cards(page).nth(4)).toHaveId('gallery_card_10');
  await expect.poll(() => cardIds(page)).toEqual(idsBefore.with(4, 'gallery_card_10'));
  await expect(counts(page)).toHaveText(['1', '0', '0']); // So the old photo has left.
  await expect(page.locator('.rapid-flyer')).toHaveCount(0);
  expect(await boxes(page)).toEqual(boxesBefore);
  await expect(cards(page).nth(4).locator('.gallery-validation-button-holder')).toHaveCSS('opacity', '1');
  expect(votes).toMatchObject([{label_id: 5, validation_result: 'Agree', undone: false}]);
  expect(consoleErrors).toEqual([]);
});

test('Enter votes and leaves focus on the replacement\'s button, and holding it votes once', async ({page,
  context}) => {
  const votes = await openRapid(page, context);
  await voteButton(page, 2, 'agree').focus();

  await page.keyboard.down('Enter');
  await expect(cards(page).nth(2)).toHaveId('gallery_card_10');
  await expect(voteButton(page, 2, 'agree')).toBeFocused();
  await page.waitForTimeout(400); // Past the pause in which a new card ignores votes, so only the key guard is left.
  for (let i = 0; i < 5; i++) await page.keyboard.down('Enter'); // Playwright marks a second down as a repeat.
  await page.keyboard.up('Enter');
  expect(votes).toHaveLength(1);

  await page.keyboard.press('Enter');
  await expect(cards(page).nth(2)).toHaveId('gallery_card_11');
  expect(votes.map((v) => [v.label_id, v.validation_result])).toEqual([[3, 'Agree'], [10, 'Agree']]);
});

test('a vote the server refuses leaves its card there to try again', async ({page, context}) => {
  let refuse;
  const held = new Promise((resolve) => { refuse = () => resolve(500); });
  await openRapid(page, context, [() => held]);
  const card = cards(page).first();

  await card.hover();
  await voteButton(page, 0, 'agree').click();
  await expect(card).toHaveClass(/gallery-card--vote-pending/);
  refuse();
  await expect(card).not.toHaveClass(/gallery-card--vote-pending/);
  await expect(card).toHaveId('gallery_card_1');

  await voteButton(page, 0, 'agree').click();
  await expect(card).toHaveId('gallery_card_10');
});

test('Undo brings the card back and clears its vote', async ({page, context}) => {
  const votes = await openRapid(page, context);
  const undo = page.locator('#gallery-rapid-undo');
  await expect(undo).toBeDisabled();
  await cards(page).nth(1).hover();
  await voteButton(page, 1, 'agree').click();
  await expect(cards(page).nth(1)).toHaveId('gallery_card_10');

  await undo.click();

  await expect(cards(page).nth(1)).toHaveId('gallery_card_2');
  await expect(voteButton(page, 1, 'agree')).toBeFocused();
  await expect(undo).toBeDisabled();
  await expect.poll(() => votes.length).toBe(2);
  expect(votes[1]).toMatchObject({label_id: 2, validation_result: 'Agree', undone: true});
});

test('Disagree asks why, and the card is replaced once a reason is picked', async ({page, context, consoleErrors}) => {
  const sent = await openRapid(page, context);
  await cards(page).nth(4).hover();
  await voteButton(page, 4, 'disagree').click();
  const reasons = page.locator('.reason-popover');
  await expect(reasons).toBeVisible();
  await expect(cards(page).nth(4)).toHaveClass(/validate-disagree/);

  await reasons.locator('[data-reason-id="driveway"]').click();

  await expect(cards(page).nth(4)).toHaveId('gallery_card_10');
  await expect(reasons).toBeHidden();
  await expect(voteButton(page, 4, 'disagree')).toBeFocused();
  expect(sent).toMatchObject([{label_id: 5, validation_result: 'Disagree'}, {label_id: 5, reason: 'driveway'}]);
  expect(consoleErrors).toEqual([]);
});

/** Votes Unsure on card 5 and leaves words in "Other…". */
async function typeReason(page) {
  await cards(page).nth(4).hover();
  await voteButton(page, 4, 'unsure').click();
  await page.locator('.reason-chips__chip--other').click();
  await page.locator('.reason-chips__other-input').fill('too dark to tell');
}

for (const [how, act] of [['clicking', (save) => save.click()], ['pressing Enter on', (save) => save.press('Enter')]]) {
  test(`a reason typed and saved by ${how} Save leaves focus on the replacement`, async ({page, context}) => {
    await openRapid(page, context);
    await typeReason(page);
    await act(page.locator('.reason-chips__other-save'));

    await expect(cards(page).nth(4)).toHaveId('gallery_card_10');
    await expect(voteButton(page, 4, 'unsure')).toBeFocused();
  });
}

test('a typed reason that can\'t be saved is not lost to a second Enter', async ({page, context}) => {
  const sent = await openRapid(page, context);
  await context.route('**/labelmap/comment', (route) => route.fulfill({status: 500, json: {}}));
  await typeReason(page);
  await page.locator('.reason-chips__other-save').press('Enter');
  await expect(page.locator('.reason-popover__hint')).not.toBeEmpty();
  await expect(page.locator('.reason-chips__other-input')).toBeFocused();
  await page.waitForTimeout(400); // Past the pause in which the vote buttons ignore a double-click.
  await page.keyboard.press('Enter');

  await expect(page.locator('.reason-chips__other-input')).toHaveValue('too dark to tell');
  expect(sent).toHaveLength(1);
});

test('one click on Undo takes back a vote that is asking why, with no other card to replace it', async ({page,
  context}) => {
  const sent = await openRapid(page, context, [], 9);
  await typeReason(page);
  await page.locator('#gallery-rapid-undo').click();

  await expect(page.locator('.reason-popover')).toBeHidden();
  await expect(voteButton(page, 4, 'unsure')).toBeFocused();
  await expect(cards(page).nth(4)).not.toHaveClass(/validate-unsure/);
  expect(sent.map((v) => [v.label_id, v.undone])).toEqual([[5, false], [5, true]]);
  expect(await cardIds(page)).toHaveLength(9);
});

test('holding Enter on Disagree picks no reason', async ({page, context}) => {
  const sent = await openRapid(page, context);
  await voteButton(page, 4, 'disagree').focus();
  await page.keyboard.down('Enter');
  const first = page.locator('.reason-popover .reason-chips__chip').first();
  await expect(first).toBeFocused();
  for (let i = 0; i < 5; i++) await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  await expect(first).toBeFocused();
  expect(sent).toHaveLength(1);

  await page.keyboard.press('Enter');
  await expect(cards(page).nth(4)).toHaveId('gallery_card_10');
  expect(sent).toHaveLength(2);
});

test('a vote on another card while asked why goes through, and both cards are replaced', async ({page, context}) => {
  const sent = await openRapid(page, context);
  await cards(page).nth(3).hover();
  await voteButton(page, 3, 'disagree').click();
  await expect(page.locator('.reason-popover')).toBeVisible();

  await cards(page).nth(8).hover();
  await voteButton(page, 8, 'agree').click();

  await expect(cards(page).nth(3)).toHaveId('gallery_card_10');
  await expect(cards(page).nth(8)).toHaveId('gallery_card_11');
  await expect(page.locator('.reason-popover')).toBeHidden();
  expect(sent.map((v) => [v.label_id, v.validation_result])).toEqual([[4, 'Disagree'], [9, 'Agree']]);
});

test('with the animation that goes into the button, the vote is counted and nothing is left over', async ({page,
  context, consoleErrors}) => {
  await openRapid(page, context, [], 9, '/gallery?rapidValidation=true&rapidAnimation=button');
  await cards(page).nth(4).hover();
  await voteButton(page, 4, 'agree').click();

  await expect(page.locator('.rapid-exit')).toHaveCount(1);
  await expect(counts(page)).toHaveText(['1', '0', '0']);
  await expect(cards(page).nth(4)).toHaveClass(/gallery-card--gone/);
  await expect(page.locator('.rapid-exit')).toHaveCount(0);
  expect(consoleErrors).toEqual([]);
});

test('a count opens its labels by keyboard, and one of those opens to have its vote changed', async ({page,
  context}) => {
  await serveAnyPano(context);
  const sent = await openRapid(page, context);
  for (const [i, slot] of [0, 1, 2].entries()) {
    await cards(page).nth(slot).hover();
    await voteButton(page, slot, 'agree').click();
    await expect(counts(page).first()).toHaveText(String(i + 1));
  }

  await page.locator('.rapid-votes__count--agree').focus();
  await page.keyboard.press('Enter');
  const labels = page.locator('.rapid-votes__label');
  await expect(labels).toHaveCount(3);
  for (let i = 0; i < 3; i++) await page.keyboard.press('Tab'); // Past the other two counts.
  await expect(labels.first()).toBeFocused();
  const holdEnter = async () => {
    for (let i = 0; i < 4; i++) await page.keyboard.down('Enter'); // Playwright marks a second down as a repeat.
    await page.keyboard.up('Enter');
  };
  await holdEnter();

  const view = page.locator('.gallery-expanded-view');
  await expect(view).toBeVisible();
  await expect(view.locator('.label-detail__title')).toBeFocused();
  await view.locator('.label-detail__close').focus();
  await holdEnter();
  await expect(view).toBeHidden();
  await expect(labels.first()).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(view).toBeVisible();
  await expect(view.locator('.label-detail__position')).toHaveText(/1\D+3/);
  await page.keyboard.press('ArrowRight');
  await expect(view.locator('.label-detail__position')).toHaveText(/2\D+3/);
  // The card takes no vote until its imagery has loaded.
  await expect(view.locator('.label-detail__pano-overlay-button--unsure')).toBeEnabled();
  await page.keyboard.press('u');
  await expect(counts(page)).toHaveText(['2', '0', '1']);
  expect(sent.at(-1)).toMatchObject({label_id: 2, validation_result: 'Unsure'});

  await page.keyboard.press('Escape'); // The reasons for Unsure,
  if (await view.isVisible()) await page.keyboard.press('Escape'); // then the view.
  await expect(view).toBeHidden();
  await expect(labels).toHaveCount(2);
  await expect(page.locator('.rapid-votes__count--agree')).toBeFocused(); // Its label has moved to another count.
  await page.keyboard.press('Escape');
  await expect(labels).toHaveCount(0);
});

test.describe('with less motion asked for', () => {
  test.use({contextOptions: {reducedMotion: 'reduce'}});

  test('a vote still swaps its card, with nothing animated', async ({page, context}) => {
    await openRapid(page, context);
    await cards(page).first().hover();
    await voteButton(page, 0, 'agree').click();

    await expect(cards(page).first()).toHaveId('gallery_card_10');
    await expect(cards(page).first()).toHaveCSS('animation-name', 'none');
    await expect(counts(page)).toHaveText(['1', '0', '0']);
  });
});
