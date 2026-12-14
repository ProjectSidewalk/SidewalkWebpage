/**
 * Tests for what counts as a person's first input (frontend/js/common/personInput.js, #6161).
 *
 * jsdom can't make a trusted event, so each test calls the module's listener by hand with an event marked trusted.
 */

import { loadModules } from './loader.js';

describe('personInput', () => {
  let personHasActed;
  let whenPersonActs;
  /** @type {Map<string, (event: object) => void>} */
  let listeners;
  let removed;

  beforeEach(async () => {
    listeners = new Map();
    removed = [];
    vi.spyOn(window, 'addEventListener').mockImplementation((type, listener) => listeners.set(type, listener));
    vi.spyOn(window, 'removeEventListener').mockImplementation((type) => removed.push(type));
    ({ personHasActed, whenPersonActs } = await loadModules('frontend/js/common/personInput.js'));
  });

  /** @returns {Promise<boolean>} Whether whenPersonActs() has resolved by now. */
  async function resolved() {
    let done = false;
    whenPersonActs().then(() => {
      done = true;
    });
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
    expect(await resolved()).toBe(false);
  });

  test('an event a script made up is not a person', async () => {
    listeners.get('click')({ type: 'click', isTrusted: false });

    expect(personHasActed()).toBe(false);
    expect(await resolved()).toBe(false);
  });

  test.each(['pointermove', 'pointerdown', 'touchstart', 'keydown', 'click'])(
    'a real %s is the person, and the listeners are dropped after it', async (type) => {
      listeners.get(type)({ type, isTrusted: true });

      expect(personHasActed()).toBe(true);
      expect(await resolved()).toBe(true);
      expect(removed.sort()).toEqual(['click', 'keydown', 'pointerdown', 'pointermove', 'touchstart']);
    });
});
