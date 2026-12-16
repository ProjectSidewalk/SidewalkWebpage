/**
 * Tells whether a person has done anything on the site yet (#6161, #6145).
 *
 * A crawler that runs our scripts never touches the page, yet every panorama built for it is billed and every
 * anonymous account made for it is kept. So a page that would build or make one unasked (a label opened from a
 * link, the Continue page) waits for the first mouse move, press, touch or key. Scrolling and focus don't count:
 * crawlers scroll, and a page can hold focus by accident.
 *
 * A cookie remembers it until the browser is closed, so someone who has acted on one of our pages isn't kept
 * waiting on the next. The server reads the cookie too, and gives such a visitor an account without showing them
 * the Continue page.
 */

// `click` is for a screen reader's press, which can arrive with no pointer or key event before it.
const INPUT_EVENTS = ['pointermove', 'pointerdown', 'touchstart', 'keydown', 'click'];

// A key-up may never reach this page (key held down, or let go in another window), so the wait for one is capped.
const KEY_UP_WAIT_MS = 1000;

// The server knows this cookie by the same name (`ControllerUtils.PersonActedCookieName`).
const COOKIE = 'sidewalk_person_acted';

/**
 * @returns {boolean} Whether the browser holds the cookie. One that blocks cookies never does, so there each page
 *     waits for its own first input.
 */
function hasCookie() {
  try {
    return document.cookie.split('; ').includes(`${COOKIE}=1`);
  } catch {
    return false;
  }
}

/**
 * Leaves the cookie that says a person has acted.
 * @returns {boolean} Whether the browser kept it, which tells whether it keeps our cookies at all.
 */
export function rememberPersonActed() {
  try {
    // It holds no secret, and without `Secure` the server can take it back over plain http too.
    document.cookie = `${COOKIE}=1; Path=/; SameSite=Lax`;
  } catch {
    // No cookies allowed here: the next page waits for an input of its own.
  }
  return hasCookie();
}

const actedEarlier = hasCookie();
let acted = actedEarlier;

/** @type {Promise<Event>} Never settles when the person acted on an earlier page. */
const firstInput = new Promise((resolve) => {
  if (actedEarlier) return;
  /** @param {Event} event */
  const onInput = (event) => {
    // An event a script made up (`el.click()`, `dispatchEvent`) says nothing about a person.
    if (!event.isTrusted) return;
    acted = true;
    for (const type of INPUT_EVENTS) window.removeEventListener(type, onInput, true);
    rememberPersonActed();
    resolve(event);
  };
  // On the way down from the window, so a handler that stops an event can't hide it from this one.
  for (const type of INPUT_EVENTS) window.addEventListener(type, onInput, { capture: true, passive: true });
});

/** @type {Promise<Event|undefined>} Already resolved, with no event, when the person acted on an earlier page. */
const firstInputLanded = actedEarlier ? Promise.resolve(undefined) : firstInput.then(landed);

/**
 * @param {Event} event - The person's first input.
 * @returns {Promise<Event>} Resolves with it once the page has reacted to it.
 */
function landed(event) {
  return new Promise((resolve) => {
  // A tick on, so the event's own handlers and default action have run (Esc closing a dialog).
    const land = () => setTimeout(() => resolve(event), 0);
    if (event.type !== 'keydown') {
      land();
      return;
    }
    // A key press isn't over until the key is back up, and some shortcuts act then (Esc closes Gallery's card).
    const cap = setTimeout(land, KEY_UP_WAIT_MS);
    window.addEventListener('keyup', () => {
      clearTimeout(cap);
      land();
    }, { capture: true, once: true });
  });
}

/**
 * @returns {boolean} Whether a person has moved the mouse, pressed, touched or typed, on this page or one before it.
 */
export function personHasActed() {
  return acted;
}

/**
 * @returns {Promise<Event|undefined>} Resolves with the person's first input once the page has reacted to it, which
 *     may have closed the card whose imagery was waiting on it. Already resolved if that is in the past; with no
 *     event if it came on an earlier page.
 */
export function whenFirstInputLands() {
  return firstInputLanded;
}
