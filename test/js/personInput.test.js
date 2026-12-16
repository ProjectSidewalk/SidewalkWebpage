/**
 * Tests for what counts as a person's first input, and that a cookie remembers it for the next page and the server
 * (frontend/js/common/personInput.js, #6161, #6145).
 *
 * jsdom can't make a trusted event, so each test calls the module's listener by hand with an event marked trusted.
 */

import { loadModules } from './loader.js';

describe('personInput', () => {
  let personHasActed;
  let whenFirstInputLands;
  let rememberPersonActed;
  /** @type {Map<string, (event: object) => void>} */
  let listeners;
  let removed;

  /** Loads the module as a page does when it opens, with whatever cookies the browser holds at that moment. */
  async function openPage() {
    listeners = new Map();
    removed = [];
    ({ personHasActed, whenFirstInputLands, rememberPersonActed }
      = await loadModules('frontend/js/common/personInput.js'));
  }

  /** What reading or writing a cookie does in a browser that refuses them outright. */
  const REFUSES = () => {
    throw new DOMException('The operation is insecure.', 'SecurityError');
  };

  /**
   * Makes the browser block cookies for the rest of the test. On the document itself, which a spy on the prototype's
   * two accessors doesn't come off cleanly.
   * @param {() => string} blocked - What reading or writing a cookie does there.
   */
  function blockCookies(blocked) {
    Object.defineProperty(document, 'cookie', { get: blocked, set: blocked, configurable: true });
  }

  afterEach(() => {
    delete document.cookie;
  });

  beforeEach(async () => {
    document.cookie = 'sidewalk_person_acted=; Path=/; Max-Age=0';
    vi.useFakeTimers();
    vi.spyOn(window, 'addEventListener').mockImplementation((type, listener) => listeners.set(type, listener));
    vi.spyOn(window, 'removeEventListener').mockImplementation((type) => removed.push(type));
    await openPage();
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

  test('the input itself is handed on, so a page can tell what the person pressed', async () => {
    const input = { type: 'pointerdown', isTrusted: true };
    listeners.get('pointerdown')(input);
    await landed();

    expect(await whenFirstInputLands()).toBe(input);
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

  describe('on the next page', () => {
    test('a person who acted on the page before is there from the start, with nothing left to wait for', async () => {
      listeners.get('pointerdown')({ type: 'pointerdown', isTrusted: true });
      await openPage();

      expect(personHasActed()).toBe(true);
      expect(await landed()).toBe(true);
    });

    test('the first input leaves the cookie the server reads, for every path and among other cookies', async () => {
      document.cookie = 'other=1; Path=/';
      listeners.get('keydown')({ type: 'keydown', isTrusted: true });

      expect(document.cookie.split('; ')).toContain('sidewalk_person_acted=1');
      document.cookie = 'other=; Path=/; Max-Age=0';
    });

    test('nobody acted before, so the page waits for an input of its own', async () => {
      await openPage();

      expect(personHasActed()).toBe(false);
      expect(await landed()).toBe(false);
    });

    test('an event a script made up on the page before is not remembered', async () => {
      listeners.get('click')({ type: 'click', isTrusted: false });
      await openPage();

      expect(personHasActed()).toBe(false);
    });

    test('a browser that blocks cookies remembers nothing, and each page still sees its own input', async () => {
      blockCookies(REFUSES);
      await openPage();

      listeners.get('touchstart')({ type: 'touchstart', isTrusted: true });
      expect(personHasActed()).toBe(true);
      expect(await landed()).toBe(true);

      await openPage();
      expect(personHasActed()).toBe(false);
    });
  });

  describe('rememberPersonActed, which also tells whether the browser keeps our cookies', () => {
    test('says yes where the cookie stays', () => {
      expect(rememberPersonActed()).toBe(true);
      expect(document.cookie.split('; ')).toContain('sidewalk_person_acted=1');
    });

    test.each([
      ['refuses with an error', REFUSES],
      ['quietly keeps nothing', () => ''],
    ])('says no in a browser that %s', (_name, blocked) => {
      blockCookies(blocked);

      expect(rememberPersonActed()).toBe(false);
    });
  });
});
