/**
 * Tests for the Continue page (frontend/js/common/ContinuePage.js, #6145): a visitor with no account gets one only
 * once a person has acted, so a crawler that opens the page, or runs it without touching it, gets none.
 */

import { loadModules } from './loader.js';
import { fakePersonInput } from './fakes.js';
import { flush, routeFetch, sentRequests } from './support/routeFetch.js';

const MESSAGES = { error: 'Something went wrong.', cookies: 'Allow cookies.' };

describe('ContinuePage', () => {
  let ContinuePage;
  let person;
  let navigate;

  const $ = (id) => document.getElementById(id);

  /**
   * Opens the page as the browser would.
   * @param {object} [opts]
   * @param {boolean} [opts.acted=false] - Whether a person has already acted on an earlier page.
   * @param {string} [opts.referrer=''] - The page the browser came from.
   */
  async function open({ acted = false, referrer = '' } = {}) {
    Object.defineProperty(document, 'referrer', { value: referrer, configurable: true });
    person = fakePersonInput(acted);
    ({ ContinuePage } = await loadModules('frontend/js/common/ContinuePage.js'));
    navigate = vi.fn();
    new ContinuePage({
      form: $('continue-form'), held: $('continue-held'), errorBox: $('continue-error'), messages: MESSAGES, navigate,
    }).start();
    await flush();
  }

  beforeEach(() => {
    window.history.replaceState(null, '', '/anonSignUp?url=%2Fexplore&regionId=5');
    document.body.innerHTML = `
      <div id="continue-error" hidden><p></p></div>
      <div id="continue-held" class="au-held">
        <form id="continue-form" method="post">
          <input type="hidden" name="csrfToken" value="token-1">
          <button type="submit">Continue</button>
        </form>
      </div>`;
  });

  test('asks for nothing while nobody has acted, which is all a crawler ever does', async () => {
    const fetchStub = routeFetch({ 'POST ': { next: '/explore?regionId=5' } });
    await open();

    expect(fetchStub).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    expect($('continue-held').classList.contains('au-held')).toBe(true);
  });

  test('a person\'s first input makes the account and goes on to the page they wanted', async () => {
    const fetchStub = routeFetch({ 'POST ': { next: '/explore?regionId=5' } });
    await open();
    person.act();
    await flush();

    const [[url, options]] = fetchStub.mock.calls;
    expect(new URL(url).pathname + new URL(url).search).toBe('/anonSignUp?url=%2Fexplore&regionId=5');
    expect(options).toEqual({
      method: 'POST',
      headers: {
        'Csrf-Token': 'token-1', 'X-Requested-With': 'XMLHttpRequest', 'X-Waited-Ms': expect.stringMatching(/^\d+$/),
      },
    });
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/explore?regionId=5');
  });

  test('someone who acted on the page before is sent on at once', async () => {
    routeFetch({ 'POST ': { next: '/validate' } });
    await open({ acted: true });

    expect(navigate).toHaveBeenCalledExactlyOnceWith('/validate');
  });

  test('the address\'s #fragment goes along to the next page', async () => {
    window.history.replaceState(null, '', '/anonSignUp?url=%2Fexplore#here');
    routeFetch({ 'POST ': { next: '/explore' } });
    await open({ acted: true });

    expect(navigate).toHaveBeenCalledExactlyOnceWith('/explore#here');
  });

  test('pressing the button asks once, however the press arrives', async () => {
    const fetchStub = routeFetch({ 'POST ': { next: '/explore' } });
    await open();
    // A real press is both the person's first input and the form's submit.
    person.act();
    $('continue-form').requestSubmit();
    await flush();

    expect(sentRequests(fetchStub)).toHaveLength(1);
    expect(navigate).toHaveBeenCalledOnce();
  });

  test('being asked too often shows the server\'s own text and leaves the button to try again', async () => {
    const answers = [{ status: 429, body: 'Too many attempts.' }, { next: '/explore' }];
    const fetchStub = routeFetch({ 'POST ': () => answers.shift() });
    await open({ acted: true });

    expect($('continue-error').hidden).toBe(false);
    expect($('continue-error').textContent).toBe('Too many attempts.');
    expect($('continue-held').classList.contains('au-held')).toBe(false);
    expect(navigate).not.toHaveBeenCalled();

    $('continue-form').requestSubmit();
    await flush();

    expect(sentRequests(fetchStub)).toHaveLength(2);
    expect($('continue-error').hidden).toBe(true);
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/explore');
  });

  test.each([
    ['a refusal', { status: 403, body: 'Forbidden' }],
    ['no answer at all', new TypeError('Failed to fetch')],
  ])('%s shows the general message', async (_name, answer) => {
    routeFetch({ 'POST ': answer });
    await open({ acted: true });

    expect($('continue-error').textContent).toBe(MESSAGES.error);
    expect(navigate).not.toHaveBeenCalled();
  });

  describe('when the browser comes back here from this same page, having dropped the cookie', () => {
    const BACK_HERE = `${window.location.origin}/anonSignUp?url=%2Fexplore`;

    test('it says cookies are needed, and no input makes another account', async () => {
      const fetchStub = routeFetch({ 'POST ': { next: '/explore' } });
      await open({ acted: true, referrer: BACK_HERE });

      expect($('continue-error').textContent).toBe(MESSAGES.cookies);
      expect($('continue-held').classList.contains('au-held')).toBe(false);
      expect(fetchStub).not.toHaveBeenCalled();
    });

    test('the button still tries again', async () => {
      routeFetch({ 'POST ': { next: '/explore' } });
      await open({ acted: true, referrer: BACK_HERE });
      $('continue-form').requestSubmit();
      await flush();

      expect(navigate).toHaveBeenCalledExactlyOnceWith('/explore');
    });

    test('coming from any other page of ours is an ordinary visit', async () => {
      routeFetch({ 'POST ': { next: '/explore' } });
      await open({ acted: true, referrer: `${window.location.origin}/` });

      expect(navigate).toHaveBeenCalledOnce();
    });
  });
});
