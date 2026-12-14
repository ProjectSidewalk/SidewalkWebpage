/**
 * Tests for what counts as a person's first input (frontend/js/common/personInput.js, #6161).
 *
 * jsdom can't make a trusted event, so each test calls the module's listener by hand with an event marked trusted.
 */

import { loadModules } from './loader.js';

describe('personInput', () => {
  let personHasActed;
  let whenFirstInputLands;
  /** @type {Map<string, (event: object) => void>} */
  let listeners;
  let removed;

  beforeEach(async () => {
    listeners = new Map();
    removed = [];
    vi.useFakeTimers();
    vi.spyOn(window, 'addEventListener').mockImplementation((type, listener) => listeners.set(type, listener));
    vi.spyOn(window, 'removeEventListener').mockImplementation((type) => removed.push(type));
    ({ personHasActed, whenFirstInputLands } = await loadModules('frontend/js/common/personInput.js'));
  });

  /**
   * @param {number} [ms=0] - How far to run the clock first.
   * @returns {Promise<boolean>} Whether whenFirstInputLands() has resolved by then.
   */
  async function landed(ms = 0) {
    let done = false;
    whenFirstInputLands().then(() => {
      done = true;
    });
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    vi.advanceTimersByTime(ms);
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    return done;
  }

  test('listens for moves, presses, touches and keys, and for nothing a crawler does', () => {
    // Other modules listen on the window too, so only the types handed this module's listener count.
    const onInput = listeners.get('pointermove');
    const types = [...listeners].filter(([, listener]) => listener === onInput).map(([type]) => type);

    expect(types.sort()).toEqual(['click', 'keydown', 'pointerdown', 'pointermove', 'touchstart']);
  });

  test('nobody has acted when the page loads', async () => {
    expect(personHasActed()).toBe(false);
    expect(await landed()).toBe(false);
  });

  test('an event a script made up is not a person', async () => {
    listeners.get('click')({ type: 'click', isTrusted: false });

    expect(personHasActed()).toBe(false);
    expect(await landed()).toBe(false);
  });

  test.each(['pointermove', 'pointerdown', 'touchstart', 'keydown', 'click'])(
    'a real %s is the person, and the listeners are dropped after it', async (type) => {
      listeners.get(type)({ type, isTrusted: true });

      expect(personHasActed()).toBe(true);
      expect(removed.sort()).toEqual(['click', 'keydown', 'pointerdown', 'pointermove', 'touchstart']);
    });

  test('an input has not landed until the tick after it, when what it did to the page is done', async () => {
    listeners.get('pointermove')({ type: 'pointermove', isTrusted: true });
    let done = false;
    whenFirstInputLands().then(() => {
      done = true;
    });
    for (let i = 0; i < 5; i += 1) await Promise.resolve();

    expect(personHasActed()).toBe(true);
    expect(done).toBe(false);
    expect(await landed()).toBe(true);
  });

  test('a key press lands when the key comes back up, which is when Gallery closes on Esc', async () => {
    listeners.get('keydown')({ type: 'keydown', isTrusted: true });
    expect(await landed(200)).toBe(false);

    listeners.get('keyup')({ type: 'keyup', isTrusted: true });
    expect(await landed()).toBe(true);
  });

  test('a key that never comes back up here is waited out for a second, no longer', async () => {
    listeners.get('keydown')({ type: 'keydown', isTrusted: true });
    expect(await landed(900)).toBe(false);
    expect(await landed(200)).toBe(true);
  });
});
