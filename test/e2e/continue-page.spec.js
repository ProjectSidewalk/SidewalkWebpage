/**
 * The Continue page (#6145): a visitor with no account, on the way to a page that needs one, gets the account only
 * once a person acts. A crawler opens pages and may scroll them, and gets none.
 */
const {test, expect, waitForAppReady, PHONE_DEVICE, PERSON_ACTED_COOKIE} = require('./fixtures');

// On to a public page, so a spec that goes through doesn't start a tool at the end.
const CONTINUE_TO_TERMS = '/anonSignUp?url=%2Fterms';

/**
 * @param {import('@playwright/test').BrowserContext} context - The test's context.
 * @returns {Promise<boolean>} Whether the browser holds a session cookie.
 */
async function hasAccount(context) {
  return (await context.cookies()).some((cookie) => cookie.name.endsWith('authenticator'));
}

/**
 * @param {import('@playwright/test').Page} page - The test's page.
 * @returns {string[]} The requests for an account the page makes from here on, filled in as they happen.
 */
function accountRequests(page) {
  const requests = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/anonSignUp') requests.push(request.url());
  });
  return requests;
}

test('a page that needs an account sends a visitor with none to the Continue page, which makes nothing unasked',
  async ({page, context, consoleErrors}) => {
    const requests = accountRequests(page);
    await page.goto('/explore?regionId=1');
    await waitForAppReady(page);

    const landed = new URL(page.url());
    expect(landed.pathname).toBe('/anonSignUp');
    expect(Object.fromEntries(landed.searchParams)).toEqual({url: '/explore', regionId: '1'});
    // A crawler scrolls; that is not a person.
    await page.evaluate(() => window.scrollTo(0, 400));
    // The button holds back a moment, then is there for someone who hasn't moved.
    await expect(page.getByRole('button', {name: 'Continue'})).toBeVisible();

    expect(requests).toEqual([]);
    expect(await hasAccount(context)).toBe(false);
    expect(consoleErrors).toEqual([]);
  });

test('a person\'s first input makes the account and goes on to the page they asked for', async ({page, context,
  consoleErrors}) => {
  await page.goto(CONTINUE_TO_TERMS);
  await waitForAppReady(page);
  const historyLength = await page.evaluate(() => window.history.length);

  await page.mouse.move(20, 20);
  await page.waitForURL('**/terms');

  expect(await hasAccount(context)).toBe(true);
  // The Continue page left no entry of its own, so Back doesn't land on it.
  expect(await page.evaluate(() => window.history.length)).toBe(historyLength);
  expect(consoleErrors).toEqual([]);
});

test('someone who has already acted on the site gets the account without ever seeing the Continue page',
  async ({page, context, consoleErrors}) => {
    await page.goto('/terms');
    await waitForAppReady(page);
    await page.keyboard.press('Shift');

    const requests = accountRequests(page);
    const answers = [];
    page.on('response', (response) => {
      if (new URL(response.url()).pathname === '/anonSignUp') answers.push(response.status());
    });
    await page.goto(CONTINUE_TO_TERMS);
    await waitForAppReady(page);

    expect(new URL(page.url()).pathname).toBe('/terms');
    // The server made the account on the way through: a redirect, with no page shown and nothing for it to ask.
    expect(answers).toEqual([303]);
    expect(requests).toEqual([]);
    expect(await hasAccount(context)).toBe(true);
    // Spent on that one account, so a browser that drops the account's cookie can't go round in circles.
    expect((await context.cookies()).map((cookie) => cookie.name)).not.toContain(PERSON_ACTED_COOKIE);
    expect(consoleErrors).toEqual([]);
  });

test('a browser that keeps no cookies is told so and is made no account at all', async ({page, context}) => {
  // What a browser set to block cookies does: writes are dropped without an error, and nothing reads back.
  await page.addInitScript(() => Object.defineProperty(document, 'cookie', {get: () => '', set: () => {}}));
  const requests = accountRequests(page);
  await page.goto('/anonSignUp?url=%2Fexplore');
  await waitForAppReady(page);

  const logged = page.waitForRequest((request) => request.url().endsWith('/userapi/logWebpageActivity')
    && request.postData() === '"AnonSignUp_CookiesNotKept"');
  await page.mouse.move(20, 20);

  await expect(page.getByRole('alert')).toContainText('cookie');
  await logged;
  await page.getByRole('button', {name: 'Continue'}).click();
  await page.waitForTimeout(500);
  expect(new URL(page.url()).pathname).toBe('/anonSignUp');
  expect(requests).toEqual([]);
  expect(await hasAccount(context)).toBe(false);
});

test('a browser that drops only the account\'s cookie is told so, and is not made a second account', async ({page,
  context}) => {
  let made = 0;
  await context.route('**/anonSignUp*', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    made += 1;
    const response = await route.fetch();
    // The fetch put the cookie in the context too; a browser that blocks cookies keeps neither copy.
    await context.clearCookies();
    const headers = response.headers();
    delete headers['set-cookie'];
    return route.fulfill({response, headers});
  });

  // On to a page that needs the account, which sends the browser back here when the cookie is gone.
  await page.goto('/anonSignUp?url=%2Fexplore');
  await waitForAppReady(page);
  await page.mouse.move(20, 20);

  await expect(page.getByRole('alert')).toContainText('cookie');
  await expect(page.getByRole('button', {name: 'Continue'})).toBeVisible();
  await page.mouse.move(60, 60);
  await page.waitForTimeout(500);
  expect(new URL(page.url()).pathname).toBe('/anonSignUp');
  expect(made).toBe(1);
});

test.describe('on a phone', () => {
  test.use(PHONE_DEVICE);

  test('a tap on Continue goes on', async ({page, context, consoleErrors}) => {
    await page.goto(CONTINUE_TO_TERMS);
    await waitForAppReady(page);

    await page.getByRole('button', {name: 'Continue'}).tap();
    await page.waitForURL('**/terms');

    expect(await hasAccount(context)).toBe(true);
    expect(consoleErrors).toEqual([]);
  });

  // A phone's first input is the tap itself, so without this a tap on the navbar would carry the visitor off to
  // the page they first asked for.
  test('a tap on a navbar link goes where the link leads, with no account made', async ({page, context}) => {
    const requests = accountRequests(page);
    await page.goto(CONTINUE_TO_TERMS);
    await waitForAppReady(page);

    await page.locator('#navbar-brand').tap();
    await page.waitForURL('**/mobileLanding');
    await waitForAppReady(page);

    expect(requests).toEqual([]);
    expect(await hasAccount(context)).toBe(false);
  });
});

test.describe('without scripts', () => {
  test.use({javaScriptEnabled: false});

  test('the Continue button posts the form', async ({page, context}) => {
    await page.goto(CONTINUE_TO_TERMS);
    expect(await hasAccount(context)).toBe(false);

    await page.getByRole('button', {name: 'Continue'}).click();
    await page.waitForURL('**/terms');

    expect(await hasAccount(context)).toBe(true);
  });
});
