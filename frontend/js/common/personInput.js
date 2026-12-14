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

let acted = false;

/** @type {Promise<void>} */
const firstInput = new Promise((resolve) => {
  /** @param {Event} event */
  const onInput = (event) => {
    // An event a script made up (`el.click()`, `dispatchEvent`) says nothing about a person.
    if (!event.isTrusted) return;
    acted = true;
    for (const type of INPUT_EVENTS) window.removeEventListener(type, onInput, true);
    resolve();
  };
  // On the way down from the window, so a handler that stops an event can't hide it from this one.
  for (const type of INPUT_EVENTS) window.addEventListener(type, onInput, { capture: true, passive: true });
});

/**
 * @returns {boolean} Whether a person has moved the mouse, pressed, touched or typed since the page loaded.
 */
export function personHasActed() {
  return acted;
}

/**
 * @returns {Promise<void>} Resolves at the person's first input; already resolved if they have acted.
 */
export function whenPersonActs() {
  return firstInput;
}
