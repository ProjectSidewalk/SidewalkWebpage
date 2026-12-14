/**
 * Tells whether a person has done anything on this page yet (#6161).
 *
 * A crawler that runs our scripts loads a page and never touches it, and every panorama built for it is still billed.
 * So a page that would build one by itself (a label opened straight from a link) waits for the first sign of a
 * person: a mouse move, a press, a touch or a key. Scrolling and focus don't count, because crawlers scroll and a
 * page can have focus by accident.
 */

// `click` is for a screen reader's press, which can arrive with no pointer or key event before it.
const INPUT_EVENTS = ['pointermove', 'pointerdown', 'touchstart', 'keydown', 'click'];

// The longest a key press is waited out for. The key-up may never reach this page: a key held down, or let go in
// another window.
const KEY_UP_WAIT_MS = 1000;

let acted = false;

/** @type {Promise<Event>} */
const firstInput = new Promise((resolve) => {
  /** @param {Event} event */
  const onInput = (event) => {
    // An event a script made up (`el.click()`, `dispatchEvent`) says nothing about a person.
    if (!event.isTrusted) return;
    acted = true;
    for (const type of INPUT_EVENTS) window.removeEventListener(type, onInput, true);
    resolve(event);
  };
  // On the way down from the window, so a handler that stops an event can't hide it from this one.
  for (const type of INPUT_EVENTS) window.addEventListener(type, onInput, { capture: true, passive: true });
});

/** @type {Promise<void>} */
const firstInputLanded = firstInput.then((event) => new Promise((resolve) => {
  // A tick on, so the event's own handlers and default action have run (Esc closing a dialog).
  const land = () => setTimeout(resolve, 0);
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
}));

/**
 * @returns {boolean} Whether a person has moved the mouse, pressed, touched or typed since the page loaded.
 */
export function personHasActed() {
  return acted;
}

/**
 * @returns {Promise<void>} Resolves once the person's first input has landed: the page has seen what it did, such
 *     as closing the card whose imagery was waiting on it. Already resolved if that is in the past.
 */
export function whenFirstInputLands() {
  return firstInputLanded;
}
