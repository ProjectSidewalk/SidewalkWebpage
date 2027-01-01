/**
 * Tests for the shared tooltip (frontend/js/common/psTooltip.js).
 *
 * Covers the two behaviors that a screenshot pass would not catch, because both only show up in motion or at an
 * edge: the placement preference (above by default, below on request, each yielding to the side that has room) and
 * the live refresh when a trigger's text changes while its tooltip is open. That second one is the Validate
 * Hide/Show toggle — it relabels itself on click with the pointer still resting on it, so a card that only read the
 * text on open would sit there describing the state the user just left.
 *
 * jsdom has no layout engine, so getBoundingClientRect is stubbed: the tooltip reports the size each test states,
 * and triggers report the rect they were assigned.
 */

import { loadModules } from './loader.js';

// Matches the constants in psTooltip.js.
const TRIGGER_GAP = 8;
const VIEWPORT_MARGIN = 8;
const TAIL_INSET = 12; // TAIL_HALF_WIDTH_PX + CORNER_RADIUS_PX

const VIEWPORT_WIDTH = 1000;
const VIEWPORT_HEIGHT = 800;
const CARD_WIDTH = 200;
const CARD_HEIGHT = 40;

// The height the card stub reports. Tests that need a tall card (the Across Cities day breakdown runs to ~250px)
// reassign this before opening one.
let cardHeight = CARD_HEIGHT;
let cardWidth = CARD_WIDTH;

/** Installs a layout stub: the tooltip card reports `cardHeight`, every other element the rect it was given. */
function stubLayout() {
  Element.prototype.getBoundingClientRect = function () {
    if (this.classList.contains('ps-tooltip')) {
      return {
        left: 0, top: 0, right: cardWidth, bottom: cardHeight, width: cardWidth, height: cardHeight,
      };
    }
    const r = this._rect || { left: 0, top: 0, width: 0, height: 0 };
    return { ...r, right: r.left + r.width, bottom: r.top + r.height };
  };
}

/** Adds a trigger at `rect` carrying `text`, plus any extra attributes. */
function addTrigger(rect, text, attrs = {}) {
  return addTriggerWith('data-ps-tooltip', rect, text, attrs);
}

/** Adds a trigger at `rect` whose card is the markup `html`, plus any extra attributes. */
function addHtmlTrigger(rect, html, attrs = {}) {
  return addTriggerWith('data-ps-tooltip-html', rect, html, attrs);
}

/** Adds a trigger at `rect` with `value` in the tooltip attribute `attr`, plus any extra attributes. */
function addTriggerWith(attr, rect, value, attrs) {
  const el = document.createElement('button');
  el.setAttribute(attr, value);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  el._rect = rect;
  document.body.appendChild(el);
  return el;
}

/** Opens a trigger's tooltip via the keyboard path, which skips the hover delay. */
function open(trigger) {
  trigger.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
  return document.getElementById('ps-tooltip');
}

/**
 * Loads psTooltip.js, returning a teardown that detaches the listeners that load registered.
 *
 * Each test needs its own load, because the module keeps `activeTrigger` and its card in a closure with no way to
 * reset them from outside. But it wires six document/window listeners on load, so without the teardown every test
 * would leave its set attached and the file would finish with nine of them stacked up — harmless here, since a
 * stale set only ever touches its own detached card, but not something to hand to the next test that counts calls.
 * addEventListener is patched on EventTarget.prototype so it catches document and window alike.
 * @returns {function(): void} Detaches every listener the load added.
 */
async function loadPsTooltip() {
  const added = [];
  const original = EventTarget.prototype.addEventListener;
  EventTarget.prototype.addEventListener = function (...args) {
    added.push([this, args]);
    return original.apply(this, args);
  };
  try {
    await loadModules('frontend/js/common/psTooltip.js');
  } finally {
    EventTarget.prototype.addEventListener = original;
  }
  return () => added.forEach(([target, args]) => target.removeEventListener(...args));
}

let unloadPsTooltip;
let resized; // Reports the card's new size to psTooltip.

beforeEach(async () => {
  document.body.innerHTML = '';
  window.innerWidth = VIEWPORT_WIDTH;
  window.innerHeight = VIEWPORT_HEIGHT;
  cardHeight = CARD_HEIGHT;
  cardWidth = CARD_WIDTH;
  stubLayout();
  // jsdom has none. Called by hand, as the browser would be for a card that changed size.
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback) { resized = callback; }

    observe() {}
  });
  unloadPsTooltip = await loadPsTooltip();
});

afterEach(() => {
  unloadPsTooltip();
  vi.unstubAllGlobals();
});

describe('psTooltip markup', () => {
  test('shows plain-text tooltips as text, markup and all (#5659)', () => {
    const trigger = addTrigger({ left: 400, top: 400, width: 40, height: 20 }, '<b>Bold</b> & <img src="x">');
    const card = open(trigger);
    expect(card.textContent).toBe('<b>Bold</b> & <img src="x">');
    expect(card.children).toHaveLength(0);
  });

  test('the markup attribute wins over the text one', () => {
    const trigger = addHtmlTrigger({ left: 400, top: 400, width: 40, height: 20 }, '<b>Card</b>',
      { 'data-ps-tooltip': 'text' });
    expect(open(trigger).querySelector('b').textContent).toBe('Card');
  });

  test('keeps formatting but never anything that could run script', () => {
    const trigger = addHtmlTrigger({ left: 400, top: 400, width: 40, height: 20 },
      '<b>Bold</b><img src="x" onerror="alert(1)"><script>alert(2)</script>');
    const card = open(trigger);
    expect(card.querySelector('b').textContent).toBe('Bold');
    expect(card.querySelector('img').hasAttribute('onerror')).toBe(false);
    expect(card.querySelector('script')).toBeNull();
  });

  test('keeps what our cards rely on: new-tab links and the shortcut-key underline', () => {
    const trigger = addHtmlTrigger({ left: 400, top: 400, width: 40, height: 20 },
      '<tag-underline>S</tag-underline>teep <a href="https://x.org" target="_blank">x</a>');
    const card = open(trigger);
    expect(card.querySelector('tag-underline').textContent).toBe('S');
    expect(card.querySelector('a').getAttribute('target')).toBe('_blank');
    expect(card.querySelector('a').getAttribute('rel')).toBe('noopener');
  });

  test('drops page-wide styles and form fields', () => {
    const trigger = addHtmlTrigger({ left: 400, top: 400, width: 40, height: 20 },
      'x<style>body{display:none}</style><form><input type="password"><button>Go</button></form>');
    const card = open(trigger);
    expect(card.querySelector('style, form, input, button')).toBeNull();
  });
});

describe('psTooltip placement', () => {
  test('opens above the trigger by default', () => {
    const trigger = addTrigger({ left: 400, top: 300, width: 100, height: 30 }, 'above');
    const card = open(trigger);

    expect(card.style.top).toBe(`${300 - CARD_HEIGHT - TRIGGER_GAP}px`);
    expect(card.classList.contains('ps-tooltip--flipped')).toBe(false);
  });

  test('flips below when there is no room above', () => {
    const trigger = addTrigger({ left: 400, top: 4, width: 100, height: 30 }, 'no room');
    const card = open(trigger);

    expect(card.style.top).toBe(`${34 + TRIGGER_GAP}px`);
    expect(card.classList.contains('ps-tooltip--flipped')).toBe(true);
  });

  test('opens below when the trigger asks for it', () => {
    const trigger = addTrigger(
      { left: 400, top: 300, width: 100, height: 30 }, 'below', { 'data-ps-tooltip-placement': 'bottom' }
    );
    const card = open(trigger);

    expect(card.style.top).toBe(`${330 + TRIGGER_GAP}px`);
    expect(card.classList.contains('ps-tooltip--flipped')).toBe(true);
  });

  test('a bottom-placed tooltip still yields to the viewport floor', () => {
    // Asking for below orders the two sides; it does not pin the card off the bottom of the screen.
    const trigger = addTrigger(
      { left: 400, top: 770, width: 100, height: 25 }, 'below', { 'data-ps-tooltip-placement': 'bottom' }
    );
    const card = open(trigger);

    expect(card.style.top).toBe(`${770 - CARD_HEIGHT - TRIGGER_GAP}px`);
    expect(card.classList.contains('ps-tooltip--flipped')).toBe(false);
  });

  test('clamps into the viewport but keeps the tail on the trigger', () => {
    const trigger = addTrigger({ left: 0, top: 300, width: 40, height: 30 }, 'at the edge');
    const card = open(trigger);

    // Centering would put the card at -80; it clamps to the margin instead.
    expect(card.style.left).toBe(`${VIEWPORT_MARGIN}px`);
    // The tail stays aimed at the trigger's center (20px), not the card's, and clears the rounded corner.
    expect(card.style.getPropertyValue('--ps-tooltip-tail-left')).toBe(`${TAIL_INSET}px`);
  });

  test('holds the tail off the far corner too', () => {
    const trigger = addTrigger({ left: 970, top: 300, width: 30, height: 30 }, 'far edge');
    const card = open(trigger);

    expect(card.style.getPropertyValue('--ps-tooltip-tail-left')).toBe(`${CARD_WIDTH - TAIL_INSET}px`);
  });

  test('keeps a tall card that fits on neither side inside the viewport', () => {
    // The Across Cities day breakdown is a ~250px card on triggers that sit mid-page. In a short window there is
    // room for it neither above nor below, and without a vertical clamp its lower rows run off screen unread.
    cardHeight = 250;
    window.innerHeight = 400;
    const trigger = addTrigger({ left: 400, top: 180, width: 100, height: 30 }, 'tall');
    const card = open(trigger);

    const top = parseFloat(card.style.top);
    expect(top).toBeGreaterThanOrEqual(VIEWPORT_MARGIN);
    expect(top + cardHeight).toBeLessThanOrEqual(400 - VIEWPORT_MARGIN);
  });

  test('drops the tail when the clamp moves the card off its trigger', () => {
    // A tail is only meaningful while an edge of the card still touches the trigger.
    cardHeight = 250;
    window.innerHeight = 400;
    const trigger = addTrigger({ left: 400, top: 180, width: 100, height: 30 }, 'tall');
    const card = open(trigger);

    expect(card.classList.contains('ps-tooltip--untailed')).toBe(true);
  });

  test('pins a card taller than the viewport to the top, so it is read from the beginning', () => {
    cardHeight = VIEWPORT_HEIGHT + 200;
    const trigger = addTrigger({ left: 400, top: 400, width: 100, height: 30 }, 'enormous');
    const card = open(trigger);

    expect(card.style.top).toBe(`${VIEWPORT_MARGIN}px`);
  });

  test('leaves an ordinary card tailed, since it still sits against its trigger', () => {
    const trigger = addTrigger({ left: 400, top: 300, width: 100, height: 30 }, 'ordinary');
    const card = open(trigger);

    expect(card.classList.contains('ps-tooltip--untailed')).toBe(false);
  });
});

describe('psTooltip live refresh', () => {
  test('re-renders when the open trigger relabels itself', async () => {
    const trigger = addTrigger({ left: 400, top: 300, width: 100, height: 30 }, 'Hide the label.');
    const card = open(trigger);
    expect(card.innerHTML).toBe('Hide the label.');

    trigger.setAttribute('data-ps-tooltip', 'Show the label again.');
    await Promise.resolve(); // MutationObserver callbacks are microtasks.

    expect(card.innerHTML).toBe('Show the label again.');
  });

  test('re-places, not just re-fills — the new string is a different width', async () => {
    const trigger = addTrigger({ left: 0, top: 300, width: 40, height: 30 }, 'Hide the label.');
    const card = open(trigger);

    card.style.setProperty('--ps-tooltip-tail-left', '999px'); // Sentinel: a re-fill alone would leave this.
    trigger.setAttribute('data-ps-tooltip', 'Show the label again.');
    await Promise.resolve();

    expect(card.style.getPropertyValue('--ps-tooltip-tail-left')).toBe(`${TAIL_INSET}px`);
  });

  test('stops watching a trigger once its tooltip is dismissed', async () => {
    const trigger = addTrigger({ left: 400, top: 300, width: 100, height: 30 }, 'Hide the label.');
    const card = open(trigger);

    document.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    trigger.setAttribute('data-ps-tooltip', 'Show the label again.');
    await Promise.resolve();

    expect(card.classList.contains('ps-tooltip--visible')).toBe(false);
    expect(card.innerHTML).toBe('Hide the label.');
  });
});

describe('psTooltip beside the trigger', () => {
  test('opens to the left, centered on the trigger, tail aimed at it', () => {
    const trigger = addTrigger(
      { left: 600, top: 300, width: 100, height: 60 }, 'left', { 'data-ps-tooltip-placement': 'left' }
    );
    const card = open(trigger);

    expect(card.classList.contains('ps-tooltip--beside-left')).toBe(true);
    expect(card.style.left).toBe(`${600 - TRIGGER_GAP - CARD_WIDTH}px`);
    expect(card.style.top).toBe(`${300 + (60 - CARD_HEIGHT) / 2}px`);
    expect(card.style.getPropertyValue('--ps-tooltip-tail-top')).toBe(`${CARD_HEIGHT / 2}px`);
  });

  test('takes the other side when the asked-for one has no room', () => {
    const trigger = addTrigger(
      { left: 20, top: 300, width: 100, height: 60 }, 'left', { 'data-ps-tooltip-placement': 'left' }
    );
    const card = open(trigger);

    expect(card.classList.contains('ps-tooltip--beside-right')).toBe(true);
    expect(card.style.left).toBe(`${120 + TRIGGER_GAP}px`);
  });

  test('falls back to above when neither side fits', () => {
    window.innerWidth = 300;
    const trigger = addTrigger(
      { left: 50, top: 300, width: 200, height: 60 }, 'left', { 'data-ps-tooltip-placement': 'left' }
    );
    const card = open(trigger);

    expect(card.className).not.toMatch(/beside/);
    expect(card.style.top).toBe(`${300 - CARD_HEIGHT - TRIGGER_GAP}px`);
  });
});

describe('psTooltip theme', () => {
  test('a light trigger gets the light card, and the next dark one takes it back', () => {
    const light = addTrigger(
      { left: 400, top: 300, width: 100, height: 30 }, 'light', { 'data-ps-tooltip-theme': 'light' }
    );
    const dark = addTrigger({ left: 400, top: 500, width: 100, height: 30 }, 'dark');

    expect(open(light).classList.contains('ps-tooltip--light')).toBe(true);
    document.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    expect(open(dark).classList.contains('ps-tooltip--light')).toBe(false);
  });
});

describe('psTooltip retirement', () => {
  test('dropping the markup attribute falls back to the text one while the card is open', async () => {
    const trigger = addHtmlTrigger({ left: 400, top: 300, width: 100, height: 30 }, '<b>Card</b>',
      { 'data-ps-tooltip': 'Plain' });
    const card = open(trigger);

    trigger.removeAttribute('data-ps-tooltip-html');
    await Promise.resolve();

    expect(card.innerHTML).toBe('Plain');
    expect(card.classList.contains('ps-tooltip--visible')).toBe(true);
  });

  test('removing the attribute takes an open card down', async () => {
    const trigger = addTrigger({ left: 400, top: 300, width: 100, height: 30 }, 'going');
    const card = open(trigger);

    trigger.removeAttribute('data-ps-tooltip');
    await Promise.resolve();

    expect(card.classList.contains('ps-tooltip--visible')).toBe(false);
  });

  test('a show still waiting out the hover delay is dropped once the attribute is gone', () => {
    // The AI tag suggestion clicked within the delay: its click removes the attribute, and the card that then
    // opened was empty.
    vi.useFakeTimers();
    const trigger = addTrigger({ left: 400, top: 300, width: 100, height: 30 }, 'quick');
    trigger.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    trigger.removeAttribute('data-ps-tooltip');
    vi.runAllTimers();

    expect(document.getElementById('ps-tooltip')?.classList.contains('ps-tooltip--visible') ?? false)
      .toBe(false);
  });

  test('a trigger removed from the page takes its card with it', async () => {
    const trigger = addTrigger({ left: 400, top: 300, width: 100, height: 30 }, 'replaced');
    const card = open(trigger);

    trigger.remove();
    await Promise.resolve();

    expect(card.classList.contains('ps-tooltip--visible')).toBe(false);
  });

  test('a trigger hiding itself takes its card with it', async () => {
    const trigger = addTrigger({ left: 400, top: 300, width: 100, height: 30 }, 'Map key');
    const card = open(trigger);

    trigger.checkVisibility = () => false; // jsdom has no layout, so stand in for the class hiding it.
    trigger.classList.add('hidden-by-page-css');
    await Promise.resolve();

    expect(card.classList.contains('ps-tooltip--visible')).toBe(false);
  });
});

describe('psTooltip accessible description', () => {
  test('describes the trigger when the card adds something to its name', () => {
    const trigger = addTrigger({ left: 400, top: 300, width: 100, height: 30 }, 'Press Z', { 'aria-label': 'Zoom in' });
    open(trigger);

    expect(trigger.getAttribute('aria-describedby')).toBe('ps-tooltip');
  });

  test('leaves it alone when the card only repeats the name', () => {
    const trigger = addTrigger({ left: 400, top: 300, width: 100, height: 30 }, 'Zoom in', { 'aria-label': 'Zoom in' });
    open(trigger);

    expect(trigger.hasAttribute('aria-describedby')).toBe(false);
  });
});

describe('psTooltip images', () => {
  test('places the card again once an image inside it loads', () => {
    // Before the image lands the card measures short and sits close above the trigger; the reload after `load`
    // measures the taller card and moves it up.
    const complete = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'complete');
    Object.defineProperty(HTMLImageElement.prototype, 'complete', { configurable: true, get: () => false });
    try {
      const trigger = addHtmlTrigger({ left: 400, top: 300, width: 100, height: 30 }, 'text<br><img src="x.png">');
      const card = open(trigger);
      expect(card.style.top).toBe(`${300 - CARD_HEIGHT - TRIGGER_GAP}px`);

      cardHeight = 200;
      card.querySelector('img').dispatchEvent(new Event('load'));

      expect(card.style.top).toBe(`${300 - 200 - TRIGGER_GAP}px`);
    } finally {
      Object.defineProperty(HTMLImageElement.prototype, 'complete', complete);
    }
  });
});

describe('psTooltip top layer', () => {
  test.each([
    ['an open dialog', () => Object.assign(document.createElement('dialog'), { open: true })],
    ['a popover', () => {
      const el = document.createElement('div');
      el.setAttribute('popover', 'manual');
      return el;
    }],
  ])('moves into %s holding the trigger, and back out for one that is not', (_, makeHost) => {
    const host = makeHost();
    document.body.appendChild(host);
    const inside = addTrigger({ left: 400, top: 300, width: 100, height: 30 }, 'inside');
    host.appendChild(inside);
    const outside = addTrigger({ left: 400, top: 500, width: 100, height: 30 }, 'outside');

    expect(open(inside).parentElement).toBe(host);
    expect(open(outside).parentElement).toBe(document.body);
  });
});

describe('psTooltip pinning (#5495)', () => {
  /** A pinnable trigger, like the Across Cities day bars, whose card carries a link. */
  function addPinnable() {
    return addHtmlTrigger(
      { left: 400, top: 300, width: 100, height: 30 },
      '<a id="card-link" href="https://example.org/admin/user/a">a</a>',
      {
        'data-ps-tooltip-pinnable': '', 'aria-haspopup': 'dialog', 'aria-expanded': 'false',
        'aria-label': 'Mon',
      },
    );
  }

  const card = () => document.getElementById('ps-tooltip');
  const isVisible = () => card()?.classList.contains('ps-tooltip--visible') ?? false;
  const isPinned = () => card()?.classList.contains('ps-tooltip--pinned') ?? false;
  const key = (target, k) => target.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }));

  test('a click pins the card open as a labeled dialog', () => {
    const trigger = addPinnable();
    trigger.click();

    expect(isVisible()).toBe(true);
    expect(isPinned()).toBe(true);
    expect(card().getAttribute('role')).toBe('dialog');
    expect(card().getAttribute('aria-label')).toBe('Mon');
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
  });

  test('a pinned card ignores the pointer passing over another trigger on the way to its links', () => {
    const trigger = addPinnable();
    const other = addTrigger({ left: 0, top: 0, width: 10, height: 10 }, 'other');
    trigger.click();
    other.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    document.dispatchEvent(new MouseEvent('mouseleave'));

    expect(isPinned()).toBe(true);
    expect(card().innerHTML).toContain('card-link');
  });

  test('focus moving from the trigger into the card keeps it pinned', () => {
    const trigger = addPinnable();
    trigger.click();
    trigger.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    document.getElementById('card-link').dispatchEvent(new FocusEvent('focusin', { bubbles: true }));

    expect(isPinned()).toBe(true);
  });

  test('focus landing elsewhere closes it', () => {
    const trigger = addPinnable();
    const elsewhere = addTrigger({ left: 0, top: 0, width: 10, height: 10 }, 'elsewhere');
    trigger.click();
    elsewhere.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));

    expect(isPinned()).toBe(false);
    expect(card().innerHTML).toBe('elsewhere');
  });

  test('a pointerdown outside closes it; one inside does not', () => {
    const trigger = addPinnable();
    trigger.click();
    document.getElementById('card-link').dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    expect(isPinned()).toBe(true);

    document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    expect(isVisible()).toBe(false);
    expect(isPinned()).toBe(false);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
  });

  test('clicking the same trigger again unpins and closes it', () => {
    const trigger = addPinnable();
    trigger.click();
    trigger.click();

    expect(isVisible()).toBe(false);
  });

  test('Enter pins from the keyboard and moves focus into the card, and Escape hands it back', () => {
    const trigger = addPinnable();
    trigger.setAttribute('tabindex', '0');
    trigger.focus();
    key(trigger, 'Enter');

    expect(isPinned()).toBe(true);
    expect(document.activeElement).toBe(card());

    key(card(), 'Escape');
    expect(isVisible()).toBe(false);
    expect(document.activeElement).toBe(trigger);
  });

  test('Escape from inside the card collapses the trigger, though Chrome blurs the card as it closes', () => {
    const trigger = addPinnable();
    trigger.setAttribute('tabindex', '0');
    trigger.focus();
    key(trigger, 'Enter');
    // Chrome blurs a focused element the moment it stops being focusable, firing focusout before the next line runs;
    // jsdom doesn't, so the card here does it by hand.
    const tip = card();
    const removeAttribute = tip.removeAttribute.bind(tip);
    tip.removeAttribute = (name) => {
      removeAttribute(name);
      if (name === 'tabindex') tip.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    };

    key(tip, 'Escape');
    expect(isPinned()).toBe(false);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
  });

  test('Space pins too, without scrolling the page', () => {
    const trigger = addPinnable();
    const event = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true });
    trigger.dispatchEvent(event);

    expect(isPinned()).toBe(true);
    expect(event.defaultPrevented).toBe(true);
  });

  test('a trigger that does not opt in is not pinned by a click', () => {
    const trigger = addTrigger({ left: 400, top: 300, width: 100, height: 30 }, 'plain');
    open(trigger);
    trigger.click();

    expect(isPinned()).toBe(false);
  });

  test('a pinned card follows its trigger through a scroll instead of closing', () => {
    const trigger = addPinnable();
    trigger.click();
    trigger._rect = { left: 400, top: 200, width: 100, height: 30 };
    window.dispatchEvent(new Event('scroll'));

    expect(isPinned()).toBe(true);
    expect(card().style.top).toBe(`${200 - CARD_HEIGHT - TRIGGER_GAP}px`);
  });

  test('a card opened by keyboard focus follows its trigger through the scroll that brings it into view', () => {
    const trigger = addTrigger({ left: 100, top: 900, width: 100, height: 30 }, 'Focused');
    trigger.focus();
    trigger._rect = { left: 100, top: 300, width: 100, height: 30 };
    window.dispatchEvent(new Event('scroll'));

    expect(isVisible()).toBe(true);
    expect(card().style.top).toBe(`${300 - CARD_HEIGHT - TRIGGER_GAP}px`);
  });

  test('a card whose trigger doesn\'t hold focus still closes on scroll', () => {
    open(addTrigger({ left: 100, top: 300, width: 100, height: 30 }, 'Hovered'));
    window.dispatchEvent(new Event('scroll'));

    expect(isVisible()).toBe(false);
  });

  test('a click no pointer made (a screen reader\'s Enter) moves focus into the card like a keyboard pin', () => {
    const trigger = addPinnable();
    trigger.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }));

    expect(isPinned()).toBe(true);
    expect(document.activeElement).toBe(card());
  });

  test('a pointer click leaves focus where it was', () => {
    const trigger = addPinnable();
    trigger.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));

    expect(isPinned()).toBe(true);
    expect(document.activeElement).not.toBe(card());
  });

  test('a pinned card closes on scroll once a redraw has detached its trigger', () => {
    const trigger = addPinnable();
    trigger.click();
    trigger.remove(); // What MiniLineChart's resize redraw does to a bar.
    window.dispatchEvent(new Event('scroll'));

    expect(isVisible()).toBe(false);
  });

  test('a held Enter pins once rather than toggling on every repeat', () => {
    const trigger = addPinnable();
    key(trigger, 'Enter');
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, repeat: true }));

    expect(isPinned()).toBe(true);
  });

  test('a modified Enter is left to whoever it belongs to', () => {
    const trigger = addPinnable();
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, ctrlKey: true }));

    expect(isVisible()).toBe(false);
  });

  test('stops describing the trigger with the card once it is a dialog', () => {
    const trigger = addPinnable();
    open(trigger);
    expect(trigger.getAttribute('aria-describedby')).toBe('ps-tooltip');

    trigger.click();
    expect(trigger.hasAttribute('aria-describedby')).toBe(false);
  });

  test('Tab off either end of a pinned card goes back to its trigger and keeps it open', () => {
    const trigger = addPinnable();
    trigger.setAttribute('tabindex', '0');
    trigger.focus();
    key(trigger, 'Enter');
    const link = document.getElementById('card-link');
    link.focus();

    const tab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    link.dispatchEvent(tab);
    expect(tab.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(trigger);
    expect(isPinned()).toBe(true);

    link.focus();
    const back = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true });
    link.dispatchEvent(back);
    expect(document.activeElement).toBe(trigger);
  });

  test('a pinned card keeps its content while focus is in it, not re-rendering the link away', async () => {
    const trigger = addPinnable();
    trigger.setAttribute('tabindex', '0');
    trigger.focus();
    key(trigger, 'Enter');
    const link = document.getElementById('card-link');
    link.focus();
    trigger.setAttribute('data-ps-tooltip-html', 'replaced');
    await Promise.resolve();

    expect(document.activeElement).toBe(link);
    expect(link.isConnected).toBe(true);
  });

  test('a pinned card closes once its trigger scrolls out of view', () => {
    const trigger = addPinnable();
    trigger.click();
    trigger._rect = { left: 400, top: -100, width: 100, height: 30 };
    window.dispatchEvent(new Event('scroll'));

    expect(isVisible()).toBe(false);
  });
});

describe('psTooltip hover and dismissal', () => {
  const card = () => document.getElementById('ps-tooltip');
  const isVisible = () => card()?.classList.contains('ps-tooltip--visible') ?? false;

  test('a pointer that leaves the page within the hover delay opens nothing', () => {
    vi.useFakeTimers();
    const trigger = addTrigger({ left: 400, top: 300, width: 100, height: 30 }, 'too slow');
    trigger.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    document.dispatchEvent(new MouseEvent('mouseleave'));
    vi.runAllTimers();

    expect(isVisible()).toBe(false);
  });

  test('the pointer leaving the page takes an open card down', () => {
    open(addTrigger({ left: 400, top: 300, width: 100, height: 30 }, 'open'));
    document.dispatchEvent(new MouseEvent('mouseleave'));

    expect(isVisible()).toBe(false);
  });

  test('moving between a trigger\'s own children leaves its card up', () => {
    const trigger = addTrigger({ left: 400, top: 300, width: 100, height: 30 }, 'steady');
    trigger.innerHTML = '<span>icon</span>';
    open(trigger);
    trigger.querySelector('span').dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));

    expect(isVisible()).toBe(true);
    expect(trigger.getAttribute('aria-describedby')).toBe('ps-tooltip');
  });

  test('focus moving to the page itself closes an open card', () => {
    open(addTrigger({ left: 400, top: 300, width: 100, height: 30 }, 'open'));
    document.dispatchEvent(new FocusEvent('focusin'));

    expect(isVisible()).toBe(false);
  });

  test('Escape dismisses a hover card and leaves focus where it was (WCAG 1.4.13)', () => {
    const other = document.createElement('input');
    document.body.appendChild(other);
    other.focus();
    open(addTrigger({ left: 400, top: 300, width: 100, height: 30 }, 'dismiss me'));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

    expect(isVisible()).toBe(false);
    expect(document.activeElement).toBe(other);
  });

  test('a style or class change that leaves the trigger visible does not re-place the card', async () => {
    const trigger = addTrigger({ left: 0, top: 300, width: 40, height: 30 }, 'stays put');
    open(trigger);
    card().style.setProperty('--ps-tooltip-tail-left', '999px'); // Sentinel: a re-place would overwrite it.
    trigger.classList.add('active');
    await Promise.resolve();

    expect(isVisible()).toBe(true);
    expect(card().style.getPropertyValue('--ps-tooltip-tail-left')).toBe('999px');
  });
});

describe('psTooltip ps-tooltip:show (copyToClipboard)', () => {
  const card = () => document.getElementById('ps-tooltip');
  const showEvent = () => new CustomEvent('ps-tooltip:show', { bubbles: true });

  test('opens the trigger\'s card at once, with no hover delay', () => {
    vi.useFakeTimers();
    const trigger = addTrigger({ left: 400, top: 300, width: 100, height: 30 }, 'Copied!');
    trigger.dispatchEvent(showEvent());

    expect(card().classList.contains('ps-tooltip--visible')).toBe(true);
    expect(card().textContent).toBe('Copied!');
  });

  test('is ignored on an element with no tooltip', () => {
    const plain = document.createElement('button');
    document.body.appendChild(plain);
    plain.dispatchEvent(showEvent());
    document.dispatchEvent(showEvent());

    expect(card()).toBeNull();
  });

  test('leaves a pinned card alone', () => {
    const pinnable = addHtmlTrigger({ left: 400, top: 300, width: 100, height: 30 }, '<a href="/x">x</a>',
      { 'data-ps-tooltip-pinnable': '' });
    const copy = addTrigger({ left: 0, top: 0, width: 10, height: 10 }, 'Copied!');
    pinnable.click();
    copy.dispatchEvent(showEvent());

    expect(card().classList.contains('ps-tooltip--pinned')).toBe(true);
    expect(card().querySelector('a')).not.toBeNull();
  });
});

describe('psTooltip edges', () => {
  test('a right-placed trigger at the right edge opens on its left', () => {
    const trigger = addTrigger(
      { left: 900, top: 300, width: 60, height: 60 }, 'right', { 'data-ps-tooltip-placement': 'right' }
    );
    const card = open(trigger);

    expect(card.classList.contains('ps-tooltip--beside-left')).toBe(true);
    expect(card.style.left).toBe(`${900 - TRIGGER_GAP - CARD_WIDTH}px`);
  });

  test('the gap grows with the tools\' --ui-scale, and an unusable value counts as 1', () => {
    const trigger = addTrigger({ left: 400, top: 300, width: 100, height: 30 }, 'scaled');
    document.documentElement.style.setProperty('--ui-scale', '2');
    try {
      expect(open(trigger).style.top).toBe(`${300 - CARD_HEIGHT - TRIGGER_GAP * 2}px`);
      document.dispatchEvent(new FocusEvent('focusout'));
      document.documentElement.style.setProperty('--ui-scale', '0');
      expect(open(trigger).style.top).toBe(`${300 - CARD_HEIGHT - TRIGGER_GAP}px`);
    } finally {
      document.documentElement.style.removeProperty('--ui-scale');
    }
  });

  test('an image that has already loaded doesn\'t move the card later', () => {
    // An <img> with no source counts as complete, so nothing waits on it.
    const trigger = addHtmlTrigger({ left: 400, top: 300, width: 100, height: 30 }, 'text<br><img alt="">');
    const card = open(trigger);
    cardHeight = 200;
    card.querySelector('img').dispatchEvent(new Event('load'));

    expect(card.style.top).toBe(`${300 - CARD_HEIGHT - TRIGGER_GAP}px`);
  });

  test('an image landing after the card moved on to another trigger leaves the new card alone', () => {
    const complete = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'complete');
    Object.defineProperty(HTMLImageElement.prototype, 'complete', { configurable: true, get: () => false });
    try {
      const first = addHtmlTrigger({ left: 400, top: 300, width: 100, height: 30 }, '<img src="x.png">');
      const img = open(first).querySelector('img');
      const card = open(addTrigger({ left: 400, top: 500, width: 100, height: 30 }, 'second'));
      img.dispatchEvent(new Event('load'));

      expect(card.textContent).toBe('second');
    } finally {
      Object.defineProperty(HTMLImageElement.prototype, 'complete', complete);
    }
  });
});

describe('psTooltip pinning edges (#5495)', () => {
  const card = () => document.getElementById('ps-tooltip');

  test('a pinnable trigger with no label or popup role is named "Details" and gets no aria-expanded', () => {
    const trigger = addHtmlTrigger({ left: 400, top: 300, width: 100, height: 30 }, '<a href="/x">x</a>',
      { 'data-ps-tooltip-pinnable': '' });
    trigger.click();
    expect(card().getAttribute('aria-label')).toBe('Details');
    expect(trigger.hasAttribute('aria-expanded')).toBe(false);

    trigger.click();
    expect(trigger.hasAttribute('aria-expanded')).toBe(false);
  });

  test('a pinnable trigger whose tooltip was taken away opens nothing when clicked', () => {
    const trigger = addTrigger({ left: 400, top: 300, width: 100, height: 30 }, 'x',
      { 'data-ps-tooltip-pinnable': '' });
    trigger.removeAttribute('data-ps-tooltip');
    trigger.click();

    expect(card()?.classList.contains('ps-tooltip--pinned') ?? false).toBe(false);
  });

  test('Tab between the links inside a pinned card is left to the browser', () => {
    const trigger = addHtmlTrigger({ left: 400, top: 300, width: 100, height: 30 },
      '<a id="one" href="/1">1</a><a id="two" href="/2">2</a>', { 'data-ps-tooltip-pinnable': '' });
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    document.getElementById('one').focus();
    const tab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    document.getElementById('one').dispatchEvent(tab);

    expect(tab.defaultPrevented).toBe(false);
    expect(card().classList.contains('ps-tooltip--pinned')).toBe(true);
  });

  test('a click aimed at the document rather than an element leaves a pinned card pinned', () => {
    const trigger = addHtmlTrigger({ left: 400, top: 300, width: 100, height: 30 }, '<a href="/x">x</a>',
      { 'data-ps-tooltip-pinnable': '' });
    trigger.click();
    document.dispatchEvent(new MouseEvent('click'));

    expect(card().classList.contains('ps-tooltip--pinned')).toBe(true);
  });
});

describe('psTooltip interactive cards (#6125)', () => {
  const HOVER_DELAY = 250;
  const LEAVE_GRACE = 200;
  const LONG_PRESS = 500;
  const card = () => document.getElementById('ps-tooltip');
  const isVisible = () => card()?.classList.contains('ps-tooltip--visible') ?? false;
  const hover = (el) => el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
  const keydown = (target, key, init = {}) => {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
    target.dispatchEvent(event);
    return event;
  };
  const keyup = (target, key) => target.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true }));

  /** A label-card-like markup: a title, a described headline and rule, a link, an image. */
  const CARD_HTML = '<div><span data-ps-tooltip-title>Narrow</span>'
    + '<p data-ps-tooltip-describe>Too narrow to roll down</p><p data-ps-tooltip-describe>At least 4 feet.</p>'
    + '<a id="std" href="https://example.org/std" data-label-card-link="standard">PROWAG</a>'
    + '<details><summary>Credits</summary><p>Photo credit</p></details><img src="x.webp" alt="x"></div>';

  /** Adds an interactive trigger (a tag button) whose card is CARD_HTML. */
  function addCardTrigger(rect = { left: 400, top: 300, width: 100, height: 30 }, attrs = {}) {
    return addHtmlTrigger(rect, CARD_HTML, { 'data-ps-tooltip-interactive': '', ...attrs });
  }

  /** Records the ps-tooltip:* events a trigger fires. */
  function recordEvents(trigger) {
    const events = [];
    for (const type of ['ps-tooltip:shown', 'ps-tooltip:hidden', 'ps-tooltip:link']) {
      trigger.addEventListener(type, (e) => events.push({ type, ...e.detail }));
    }
    return events;
  }

  /** Dispatches a pointer event of the given pointerType; jsdom's PointerEvent support varies, so it is built up. */
  function pointer(target, type, pointerType, init = {}) {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, ...init });
    Object.defineProperty(event, 'pointerType', { value: pointerType });
    target.dispatchEvent(event);
    return event;
  }

  describe('hoverable and persistent (WCAG 1.4.13)', () => {
    test('opens after the usual hover delay and then takes the pointer', () => {
      vi.useFakeTimers();
      const trigger = addCardTrigger();
      hover(trigger);
      vi.advanceTimersByTime(HOVER_DELAY);

      expect(isVisible()).toBe(true);
      expect(card().classList.contains('ps-tooltip--interactive')).toBe(true);
    });

    test('stays up while the pointer moves from the trigger onto the card', () => {
      vi.useFakeTimers();
      const trigger = addCardTrigger();
      hover(trigger);
      vi.advanceTimersByTime(HOVER_DELAY);
      hover(document.body); // The gap between the two.
      vi.advanceTimersByTime(LEAVE_GRACE - 50);
      hover(card().querySelector('p'));
      vi.advanceTimersByTime(5000);

      expect(isVisible()).toBe(true);
    });

    test('closes a moment after the pointer has left both trigger and card, not at once', () => {
      vi.useFakeTimers();
      const trigger = addCardTrigger();
      hover(trigger);
      vi.advanceTimersByTime(HOVER_DELAY);
      hover(card().querySelector('p'));
      hover(document.body);

      vi.advanceTimersByTime(LEAVE_GRACE - 1);
      expect(isVisible()).toBe(true);
      vi.advanceTimersByTime(1);
      expect(isVisible()).toBe(false);
    });

    test('crossing another trigger on the way to the card does not swap it', () => {
      vi.useFakeTimers();
      const trigger = addCardTrigger();
      const neighbour = addCardTrigger({ left: 400, top: 340, width: 100, height: 30 });
      hover(trigger);
      vi.advanceTimersByTime(HOVER_DELAY);
      hover(neighbour);
      vi.advanceTimersByTime(HOVER_DELAY - 50);
      hover(card().querySelector('p'));
      vi.advanceTimersByTime(5000);

      expect(isVisible()).toBe(true);
      expect(neighbour.hasAttribute('aria-describedby')).toBe(false);
    });

    test('resting on another trigger for the hover delay swaps to its card', () => {
      vi.useFakeTimers();
      const trigger = addCardTrigger();
      const neighbour = addCardTrigger({ left: 400, top: 340, width: 100, height: 30 });
      const events = recordEvents(trigger);
      hover(trigger);
      vi.advanceTimersByTime(HOVER_DELAY);
      hover(neighbour);
      vi.advanceTimersByTime(HOVER_DELAY);

      expect(isVisible()).toBe(true);
      expect(neighbour.getAttribute('aria-describedby')).toContain('ps-tooltip-desc');
      expect(events.map((e) => e.type)).toEqual(['ps-tooltip:shown', 'ps-tooltip:hidden']);
    });

    test('a card that does not opt in still closes the moment the pointer leaves', () => {
      vi.useFakeTimers();
      const trigger = addTrigger({ left: 400, top: 300, width: 100, height: 30 }, 'plain');
      hover(trigger);
      vi.advanceTimersByTime(HOVER_DELAY);
      hover(document.body);

      expect(isVisible()).toBe(false);
      expect(card().classList.contains('ps-tooltip--interactive')).toBe(false);
    });

    test('focus landing on a link inside the card (a mouse press on it) keeps the card up', () => {
      const trigger = addCardTrigger();
      open(trigger);
      trigger.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: card().querySelector('a') }));
      card().querySelector('a').dispatchEvent(new FocusEvent('focusin', { bubbles: true }));

      expect(isVisible()).toBe(true);
    });

    test('opening or closing a disclosure in the card places it again', () => {
      const trigger = addCardTrigger();
      open(trigger);
      expect(card().style.top).toBe(`${300 - CARD_HEIGHT - TRIGGER_GAP}px`);
      cardHeight = 120;
      card().querySelector('details').dispatchEvent(new Event('toggle'));

      expect(card().style.top).toBe(`${300 - 120 - TRIGGER_GAP}px`);
    });

    test('reports a disclosure opening or closing on the trigger, for logging (#6148)', () => {
      const trigger = addCardTrigger();
      const toggles = [];
      trigger.addEventListener('ps-tooltip:toggle', (e) => toggles.push([e.detail.details.tagName, e.detail.open]));
      open(trigger);
      const details = card().querySelector('details');
      details.open = true;
      details.dispatchEvent(new Event('toggle'));
      details.open = false;
      details.dispatchEvent(new Event('toggle'));

      expect(toggles).toEqual([['DETAILS', true], ['DETAILS', false]]);
    });
  });

  describe('a disclosure closing under a pointer that hasn\'t moved (#6148)', () => {
    /** @param {string} type @param {number} x - Fires a pointer or mouse event of that type on the page, off the card. */
    const at = (type, x) => document.body.dispatchEvent(Object.assign(
      new MouseEvent(type, { bubbles: true, clientX: x, clientY: 50 }), { pointerType: 'mouse' }));

    /** @param {number} detail - Clicks the card's disclosure, at the same spot: 1 for a pointer's click, 0 for a key's. */
    const clickDetails = (detail) => {
      const details = card().querySelector('details');
      details.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 100, clientY: 50, detail }));
      details.dispatchEvent(new Event('toggle'));
    };

    test('keeps the card until the pointer moves, though the card has left it', () => {
      vi.useFakeTimers();
      const trigger = addCardTrigger();
      hover(trigger);
      vi.advanceTimersByTime(HOVER_DELAY);
      hover(card());
      clickDetails(1);
      at('mouseover', 100);
      vi.advanceTimersByTime(LEAVE_GRACE * 2);
      expect(isVisible()).toBe(true);

      at('pointermove', 110);
      vi.advanceTimersByTime(LEAVE_GRACE);
      expect(isVisible()).toBe(false);
    });

    test('a disclosure toggled from the keyboard says nothing about the pointer', () => {
      vi.useFakeTimers();
      const trigger = addCardTrigger();
      hover(trigger);
      vi.advanceTimersByTime(HOVER_DELAY);
      hover(card());
      clickDetails(0);
      at('mouseover', 100);
      vi.advanceTimersByTime(LEAVE_GRACE);
      expect(isVisible()).toBe(false);
    });

    test('a card closed meanwhile leaves the next trigger under the pointer free to open', () => {
      vi.useFakeTimers();
      const trigger = addCardTrigger();
      hover(trigger);
      vi.advanceTimersByTime(HOVER_DELAY);
      hover(card());
      clickDetails(1);
      keydown(trigger, 'Escape');
      expect(isVisible()).toBe(false);

      const next = addCardTrigger();
      next.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, clientX: 100, clientY: 50 }));
      vi.advanceTimersByTime(HOVER_DELAY);
      expect(isVisible()).toBe(true);
    });
  });

  describe('a trigger\'s own open delay (data-ps-tooltip-delay, #6148)', () => {
    test('replaces the hover delay before its card opens', () => {
      vi.useFakeTimers();
      const trigger = addCardTrigger(undefined, { 'data-ps-tooltip-delay': '700' });
      hover(trigger);
      vi.advanceTimersByTime(699);
      expect(isVisible()).toBe(false);
      vi.advanceTimersByTime(1);
      expect(isVisible()).toBe(true);
    });

    test('a value that isn\'t a whole number of milliseconds leaves the usual delay', () => {
      vi.useFakeTimers();
      for (const bad of ['', 'soon', '-5', '1.5']) {
        const trigger = addCardTrigger(undefined, { 'data-ps-tooltip-delay': bad });
        hover(trigger);
        vi.advanceTimersByTime(HOVER_DELAY - 1);
        expect(isVisible()).toBe(false);
        vi.advanceTimersByTime(1);
        expect(isVisible()).toBe(true);
        hover(document.body);
        vi.advanceTimersByTime(LEAVE_GRACE);
        trigger.remove();
      }
    });

    test('keyboard focus still opens the card at once', () => {
      const trigger = addCardTrigger(undefined, { 'data-ps-tooltip-delay': '700' });
      open(trigger);
      expect(isVisible()).toBe(true);
    });

    test('swapping to it from another open card takes the usual delay: by then the reader is browsing cards', () => {
      vi.useFakeTimers();
      const first = addCardTrigger();
      const second = addCardTrigger({ left: 520, top: 300, width: 100, height: 30 }, { 'data-ps-tooltip-delay': '700' });
      hover(first);
      vi.advanceTimersByTime(HOVER_DELAY);
      hover(second);
      vi.advanceTimersByTime(HOVER_DELAY);
      expect(isVisible()).toBe(true);
      expect(second.hasAttribute('aria-describedby')).toBe(true);
    });
  });

  describe('docked beside a panel', () => {
    test('sits beside the named ancestor, level with the trigger, tail aimed at it', () => {
      const panel = document.createElement('div');
      panel.className = 'panel';
      panel._rect = { left: 200, top: 100, width: 300, height: 500 };
      document.body.appendChild(panel);
      const trigger = addCardTrigger({ left: 250, top: 400, width: 60, height: 20 },
        { 'data-ps-tooltip-placement': 'right', 'data-ps-tooltip-dock': '.panel' });
      panel.appendChild(trigger);
      const c = open(trigger);

      expect(c.classList.contains('ps-tooltip--beside-right')).toBe(true);
      expect(c.style.left).toBe(`${500 + TRIGGER_GAP}px`);
      expect(c.style.top).toBe(`${400 + 10 - CARD_HEIGHT / 2}px`);
      expect(c.style.getPropertyValue('--ps-tooltip-tail-top')).toBe(`${CARD_HEIGHT / 2}px`);
    });

    /**
     * @param {number} top - The panel's top edge.
     * @param {number} height - The panel's height.
     * @param {string} [placement] - The side asked for.
     * @returns {HTMLElement} The open card of a trigger in the panel's second row.
     */
    const openAbove = (top, height, placement = 'top') => {
      const panel = document.createElement('div');
      panel.className = 'panel';
      panel._rect = { left: 200, top, width: 300, height };
      document.body.appendChild(panel);
      const trigger = addCardTrigger({ left: 320, top: top + 40, width: 60, height: 20 },
        { 'data-ps-tooltip-placement': placement, 'data-ps-tooltip-dock': '.panel' });
      panel.appendChild(trigger);
      return open(trigger);
    };

    test('a top placement clears the whole panel, not just the trigger', () => {
      expect(openAbove(400, 80).style.top).toBe(`${400 - CARD_HEIGHT - TRIGGER_GAP}px`);
    });

    test('goes below the panel when there is no room above', () => {
      const c = openAbove(10, 80);
      expect(c.classList.contains('ps-tooltip--flipped')).toBe(true);
      expect(c.style.top).toBe(`${90 + TRIGGER_GAP}px`);
    });

    test('goes beside the panel when there is room neither above nor below', () => {
      const c = openAbove(5, window.innerHeight - 10);
      expect(c.classList.contains('ps-tooltip--beside-right')).toBe(true);
      expect(c.style.left).toBe(`${500 + TRIGGER_GAP}px`);
    });

    test('a bottom placement goes below the panel even with room above', () => {
      const c = openAbove(300, 80, 'bottom');
      expect(c.style.top).toBe(`${380 + TRIGGER_GAP}px`);
    });

    test('a card that outgrows its side stays on it, moved to fit, and the next card chooses afresh', () => {
      const c = openAbove(100, 80);
      expect(c.style.top).toBe(`${100 - CARD_HEIGHT - TRIGGER_GAP}px`);
      cardHeight = 150;
      resized();
      expect(c.classList.contains('ps-tooltip--flipped')).toBe(false);
      expect(c.classList.contains('ps-tooltip--untailed')).toBe(true);

      document.activeElement.blur();
      document.querySelector('.panel').remove();
      expect(openAbove(100, 80).classList.contains('ps-tooltip--flipped')).toBe(true);
    });

    test('a card beside the panel that widens past the viewport\'s edge is moved back inside it', () => {
      const c = openAbove(5, window.innerHeight - 10);
      cardWidth = window.innerWidth - 300;
      resized();
      expect(parseFloat(c.style.left) + cardWidth).toBeLessThan(window.innerWidth);
      expect(c.classList.contains('ps-tooltip--untailed')).toBe(true);
    });
  });

  describe('dismissible: Escape closes the card and nothing else', () => {
    let pageKeyup;
    let pageKeydown;

    beforeEach(() => {
      // Explore acts on Escape at keyup (KeyboardManager), on window, registered after this file has loaded.
      pageKeyup = vi.fn();
      pageKeydown = vi.fn();
      window.addEventListener('keyup', pageKeyup);
      document.addEventListener('keydown', pageKeydown);
    });

    afterEach(() => {
      window.removeEventListener('keyup', pageKeyup);
      document.removeEventListener('keydown', pageKeydown);
    });

    test('the first Escape closes the card, and the page never hears it', () => {
      const trigger = addCardTrigger();
      open(trigger);
      keydown(trigger, 'Escape');
      keyup(trigger, 'Escape');

      expect(isVisible()).toBe(false);
      expect(pageKeydown).not.toHaveBeenCalled();
      expect(pageKeyup).not.toHaveBeenCalled();
    });

    test('the second Escape reaches the page as before', () => {
      const trigger = addCardTrigger();
      open(trigger);
      keydown(trigger, 'Escape');
      keyup(trigger, 'Escape');
      keydown(trigger, 'Escape');
      keyup(trigger, 'Escape');

      expect(pageKeyup).toHaveBeenCalledTimes(1);
    });

    test('a card that does not opt in lets Escape through, as before', () => {
      const trigger = addTrigger({ left: 400, top: 300, width: 100, height: 30 }, 'plain');
      open(trigger);
      keydown(trigger, 'Escape');
      keyup(trigger, 'Escape');

      expect(isVisible()).toBe(false);
      expect(pageKeyup).toHaveBeenCalledTimes(1);
    });
  });

  describe('keyboard', () => {
    test('focus opens the card at once, described by its headline and rule rather than the whole card', () => {
      const trigger = addCardTrigger();
      trigger.focus();

      expect(isVisible()).toBe(true);
      const ids = trigger.getAttribute('aria-describedby').split(' ');
      expect(ids.map((id) => document.getElementById(id).textContent))
        .toEqual(['Too narrow to roll down', 'At least 4 feet.']);
    });

    test('Alt+Up moves focus into the card, a dialog named by its title, without the page seeing the key', () => {
      const pageKeydown = vi.fn();
      document.addEventListener('keydown', pageKeydown);
      try {
        const trigger = addCardTrigger();
        trigger.focus();
        const event = keydown(trigger, 'ArrowUp', { altKey: true });

        expect(event.defaultPrevented).toBe(true);
        expect(pageKeydown).not.toHaveBeenCalled();
        expect(card().contains(document.activeElement)).toBe(true);
        expect(card().getAttribute('role')).toBe('dialog');
        expect(document.getElementById(card().getAttribute('aria-labelledby')).textContent).toBe('Narrow');
      } finally {
        document.removeEventListener('keydown', pageKeydown);
      }
    });

    test('Alt+Up with no card open is left alone', () => {
      const trigger = addCardTrigger();
      const event = keydown(trigger, 'ArrowUp', { altKey: true });
      expect(event.defaultPrevented).toBe(false);
    });

    test('Escape from inside the card closes it and hands focus back to the trigger', () => {
      const trigger = addCardTrigger();
      trigger.focus();
      keydown(trigger, 'ArrowUp', { altKey: true });
      keydown(document.activeElement, 'Escape');

      expect(isVisible()).toBe(false);
      expect(document.activeElement).toBe(trigger);
    });

    test('Tab past the card\'s last stop returns to the trigger, and the summary is a stop', () => {
      const trigger = addCardTrigger();
      trigger.focus();
      keydown(trigger, 'ArrowUp', { altKey: true });
      card().querySelector('summary').focus();
      const tab = keydown(document.activeElement, 'Tab');

      expect(tab.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(trigger);
      expect(isVisible()).toBe(true);
    });
  });

  describe('touch', () => {
    test('a long-press opens the card, pinned, without the control\'s own tap action', () => {
      vi.useFakeTimers();
      const trigger = addCardTrigger();
      const tap = vi.fn();
      trigger.addEventListener('click', tap);
      pointer(trigger, 'pointerdown', 'touch');
      vi.advanceTimersByTime(LONG_PRESS);

      expect(isVisible()).toBe(true);
      expect(card().classList.contains('ps-tooltip--pinned')).toBe(true);
      pointer(trigger, 'pointerup', 'touch');
      trigger.click();
      expect(tap).not.toHaveBeenCalled();
      expect(pointer(trigger, 'contextmenu', 'touch').defaultPrevented).toBe(true);
    });

    test('a plain tap is the control\'s, and opens no card', () => {
      vi.useFakeTimers();
      const trigger = addCardTrigger();
      const tap = vi.fn();
      trigger.addEventListener('click', tap);
      pointer(trigger, 'pointerdown', 'touch');
      vi.advanceTimersByTime(100);
      pointer(trigger, 'pointerup', 'touch');
      trigger.click();
      vi.advanceTimersByTime(LONG_PRESS);

      expect(tap).toHaveBeenCalledTimes(1);
      expect(isVisible()).toBe(false);
    });

    test('a finger that moves (a scroll) is not a long-press', () => {
      vi.useFakeTimers();
      const trigger = addCardTrigger();
      pointer(trigger, 'pointerdown', 'touch', { clientX: 10, clientY: 10 });
      pointer(trigger, 'pointermove', 'touch', { clientX: 10, clientY: 40 });
      vi.advanceTimersByTime(LONG_PRESS);

      expect(isVisible()).toBe(false);
    });

    test('a mouse held down is not a long-press', () => {
      vi.useFakeTimers();
      const trigger = addCardTrigger();
      pointer(trigger, 'pointerdown', 'mouse');
      vi.advanceTimersByTime(LONG_PRESS);

      expect(card()?.classList.contains('ps-tooltip--pinned') ?? false).toBe(false);
    });
  });

  describe('events, for logging', () => {
    test('shown says how the card opened; hidden says how it closed and how long it was open', () => {
      vi.useFakeTimers();
      const trigger = addCardTrigger();
      const events = recordEvents(trigger);
      hover(trigger);
      vi.advanceTimersByTime(HOVER_DELAY);
      vi.advanceTimersByTime(1500);
      hover(document.body);
      vi.advanceTimersByTime(LEAVE_GRACE);

      expect(events).toEqual([
        { type: 'ps-tooltip:shown', via: 'hover' },
        { type: 'ps-tooltip:hidden', via: 'leave', durationMs: 1500 + LEAVE_GRACE },
      ]);
    });

    test.each([
      ['focus', 'escape', (t) => t.focus(), (t) => keydown(t, 'Escape')],
      ['focus', 'blur', (t) => t.focus(), (t) => t.blur()],
      ['focus', 'removed', (t) => t.focus(), (t) => t.remove()],
      ['touch', 'outside', (t) => {
        pointer(t, 'pointerdown', 'touch');
        vi.advanceTimersByTime(LONG_PRESS);
      }, () => pointer(document.body, 'pointerdown', 'touch')],
    ])('opened by %s, closed by %s', async (openedVia, closedVia, openIt, closeIt) => {
      vi.useFakeTimers();
      const trigger = addCardTrigger();
      const events = recordEvents(trigger);
      openIt(trigger);
      closeIt(trigger);
      await Promise.resolve(); // MutationObserver callbacks run as microtasks.

      expect(events.map(({ type, via }) => [type, via])).toEqual([
        ['ps-tooltip:shown', openedVia], ['ps-tooltip:hidden', closedVia],
      ]);
    });

    test('a re-render or re-placement of the open card fires nothing new', async () => {
      const trigger = addCardTrigger();
      const events = recordEvents(trigger);
      open(trigger);
      trigger.setAttribute('data-ps-tooltip-html', `${CARD_HTML}<p>more</p>`);
      await Promise.resolve();
      card().querySelector('img').dispatchEvent(new Event('load'));

      expect(events.map((e) => e.type)).toEqual(['ps-tooltip:shown']);
    });

    test('a click on a link inside the card is reported with the link', () => {
      const trigger = addCardTrigger();
      const events = recordEvents(trigger);
      open(trigger);
      card().querySelector('a').addEventListener('click', (e) => e.preventDefault()); // jsdom can't navigate.
      card().querySelector('a').click();

      const link = events.find((e) => e.type === 'ps-tooltip:link');
      expect(link.link.dataset.labelCardLink).toBe('standard');
      expect(isVisible()).toBe(true);
    });

    test('a card that does not opt in fires none of these', () => {
      const trigger = addTrigger({ left: 400, top: 300, width: 100, height: 30 }, 'plain');
      const events = recordEvents(trigger);
      open(trigger);
      keydown(trigger, 'Escape');

      expect(events).toEqual([]);
    });
  });

  describe('review round 1 (#6148)', () => {
    const pageKeyup = vi.fn();
    beforeEach(() => {
      pageKeyup.mockClear();
      window.addEventListener('keyup', pageKeyup);
    });
    afterEach(() => window.removeEventListener('keyup', pageKeyup));

    /** Opens the card from the pointer, as a labeler resting on a tag does. */
    function hoverOpen(trigger) {
      vi.useFakeTimers();
      hover(trigger);
      vi.advanceTimersByTime(HOVER_DELAY);
      expect(isVisible()).toBe(true);
    }

    test('a host closing the panel that holds the trigger closes its card at once, logged as closed', () => {
      const panel = document.createElement('div');
      document.body.append(panel);
      const trigger = addCardTrigger();
      panel.append(trigger);
      const events = recordEvents(trigger);
      hoverOpen(trigger);
      const otherPanel = document.createElement('div');
      document.body.append(otherPanel);
      otherPanel.dispatchEvent(new CustomEvent('ps-tooltip:hide', { bubbles: true })); // Not its panel.
      expect(isVisible()).toBe(true);

      panel.dispatchEvent(new CustomEvent('ps-tooltip:hide', { bubbles: true }));
      expect(isVisible()).toBe(false);
      expect(events.at(-1)).toMatchObject({ type: 'ps-tooltip:hidden', via: 'closed' });
    });

    test('after a host close, the card stays shut while the pointer is still on its trigger, and opens again after',
      () => {
        const trigger = addCardTrigger();
        trigger.innerHTML = '<span class="icon"></span><span class="caption">Curb Ramp</span>';
        hoverOpen(trigger);
        trigger.dispatchEvent(new CustomEvent('ps-tooltip:hide', { bubbles: true }));
        hover(trigger.querySelector('.caption')); // Moving down the button, toward the pano.
        vi.advanceTimersByTime(HOVER_DELAY * 4);
        expect(isVisible()).toBe(false);

        hover(document.body);
        hover(trigger);
        vi.advanceTimersByTime(HOVER_DELAY);
        expect(isVisible()).toBe(true);
      });

    test('Alt+Up enters the card again after Tab has wrapped focus back to the trigger', () => {
      const trigger = addCardTrigger();
      trigger.focus();
      keydown(trigger, 'ArrowUp', { altKey: true });
      keydown(document.activeElement, 'Tab', { shiftKey: true });
      expect(document.activeElement).toBe(trigger);

      const event = keydown(trigger, 'ArrowUp', { altKey: true });
      expect(event.defaultPrevented).toBe(true);
      expect(card().contains(document.activeElement)).toBe(true);
    });

    test('a plain ArrowUp (an Explore shortcut) never moves focus into the card', () => {
      const trigger = addCardTrigger();
      trigger.focus();
      const event = keydown(trigger, 'ArrowUp');
      expect(event.defaultPrevented).toBe(false);
      expect(document.activeElement).toBe(trigger);
      expect(card().classList.contains('ps-tooltip--pinned')).toBe(false);
    });

    test('Alt+Up does nothing to a card the pointer opened while focus is elsewhere', () => {
      const trigger = addCardTrigger();
      hoverOpen(trigger);
      const event = keydown(document.body, 'ArrowUp', { altKey: true });
      expect(event.defaultPrevented).toBe(false);
      expect(card().classList.contains('ps-tooltip--pinned')).toBe(false);
    });

    test('Tab from Credits returns to the trigger when the only later link is inside the closed Credits', () => {
      const trigger = addHtmlTrigger({ left: 400, top: 300, width: 100, height: 30 },
        '<div><span data-ps-tooltip-title>Bumpy</span><p data-ps-tooltip-describe>Bumps</p>'
        + '<details><summary>Credits</summary><a href="https://example.org/license">License</a></details></div>',
        { 'data-ps-tooltip-interactive': '' });
      trigger.focus();
      keydown(trigger, 'ArrowUp', { altKey: true });
      card().querySelector('summary').focus();
      const tab = keydown(document.activeElement, 'Tab');

      expect(tab.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(trigger);
    });

    test('a click on the card\'s text, with focus on the trigger, leaves the card open', () => {
      const trigger = addCardTrigger();
      trigger.focus();
      pointer(card().querySelector('p'), 'pointerdown', 'mouse');
      trigger.blur(); // Focus goes nowhere: the text isn't focusable.
      expect(isVisible()).toBe(true);
    });

    test('a touch tap\'s compatibility mouseover opens no card', () => {
      vi.useFakeTimers();
      const trigger = addCardTrigger();
      pointer(trigger, 'pointerdown', 'touch');
      pointer(trigger, 'pointerup', 'touch');
      hover(trigger);
      vi.advanceTimersByTime(HOVER_DELAY * 2);
      expect(isVisible()).toBe(false);

      // A mouse later on still gets its card.
      pointer(document.body, 'pointerdown', 'mouse');
      hover(document.body);
      hover(trigger);
      vi.advanceTimersByTime(HOVER_DELAY);
      expect(isVisible()).toBe(true);
    });

    test('scrolling inside an over-tall card leaves it open', () => {
      const trigger = addCardTrigger();
      hoverOpen(trigger);
      card().firstElementChild.dispatchEvent(new Event('scroll'));
      expect(isVisible()).toBe(true);
    });

    test('an Escape held past key repeat still closes only the card', () => {
      const pageKeydown = vi.fn();
      document.addEventListener('keydown', pageKeydown);
      try {
        const trigger = addCardTrigger();
        trigger.focus();
        keydown(trigger, 'Escape');
        keydown(trigger, 'Escape', { repeat: true });
        keyup(trigger, 'Escape');
        expect(pageKeyup).not.toHaveBeenCalled();
        expect(pageKeydown).not.toHaveBeenCalled();
      } finally {
        document.removeEventListener('keydown', pageKeydown);
      }
    });

    test('another key between the closing Escape and its keyup gives the next Escape keyup back to the page', () => {
      const trigger = addCardTrigger();
      trigger.focus();
      keydown(trigger, 'Escape');
      keydown(trigger, 'x');
      keyup(trigger, 'Escape');
      expect(pageKeyup).toHaveBeenCalledTimes(1);
    });

    test('Escape with focus inside an unpinned card hands focus back to the trigger', () => {
      const trigger = addCardTrigger();
      trigger.focus();
      card().querySelector('summary').focus(); // A click on Credits.
      keydown(document.activeElement, 'Escape');
      expect(document.activeElement).toBe(trigger);
    });

    test('the leave grace runs from when the pointer left, however many elements it crosses after', () => {
      const trigger = addCardTrigger();
      const elsewhere = document.createElement('div');
      document.body.append(elsewhere);
      hoverOpen(trigger);
      hover(document.body);
      vi.advanceTimersByTime(LEAVE_GRACE / 2);
      hover(elsewhere);
      vi.advanceTimersByTime(LEAVE_GRACE / 2);
      expect(isVisible()).toBe(false);
    });

    test('the swap delay runs from reaching the neighbour, not from each of its children', () => {
      const trigger = addCardTrigger();
      const neighbour = addCardTrigger({ left: 400, top: 340, width: 100, height: 30 });
      neighbour.innerHTML = '<span>icon</span><span>caption</span>';
      hoverOpen(trigger);
      hover(neighbour.firstElementChild);
      vi.advanceTimersByTime(HOVER_DELAY / 2);
      hover(neighbour.lastElementChild);
      vi.advanceTimersByTime(HOVER_DELAY / 2);
      expect(neighbour.getAttribute('aria-describedby')).toContain('ps-tooltip-desc');
    });

    test('a pointer back on the trigger within the grace keeps the card', () => {
      const trigger = addCardTrigger();
      hoverOpen(trigger);
      hover(document.body);
      vi.advanceTimersByTime(LEAVE_GRACE / 2);
      hover(trigger);
      vi.advanceTimersByTime(LEAVE_GRACE * 5);
      expect(isVisible()).toBe(true);
    });

    test('closing the card drops a swap still waiting', () => {
      const trigger = addCardTrigger();
      const neighbour = addCardTrigger({ left: 400, top: 340, width: 100, height: 30 });
      hoverOpen(trigger);
      hover(neighbour);
      keydown(document.body, 'Escape');
      vi.advanceTimersByTime(HOVER_DELAY * 2);
      expect(isVisible()).toBe(false);
    });

    test('a plain tooltip that becomes a card while showing reports the opening, and its links', async () => {
      const trigger = addHtmlTrigger({ left: 400, top: 300, width: 100, height: 30 }, 'Press C');
      const events = recordEvents(trigger);
      open(trigger);
      trigger.setAttribute('data-ps-tooltip-interactive', '');
      trigger.setAttribute('data-ps-tooltip-html', CARD_HTML);
      await Promise.resolve();
      card().querySelector('a').addEventListener('click', (e) => e.preventDefault());
      card().querySelector('a').click();

      expect(events.map((e) => e.type)).toEqual(['ps-tooltip:shown', 'ps-tooltip:link']);
    });

    test('describe parts mean nothing to a card that does not opt in', () => {
      const trigger = addHtmlTrigger({ left: 400, top: 300, width: 100, height: 30 },
        '<p data-ps-tooltip-describe>Part</p><p>Rest</p>');
      open(trigger);
      expect(trigger.getAttribute('aria-describedby')).toBe('ps-tooltip');
    });

    test('a link outside the card is not reported as the card\'s', () => {
      const trigger = addCardTrigger();
      const events = recordEvents(trigger);
      open(trigger);
      const other = document.createElement('a');
      other.href = 'https://example.org/';
      other.addEventListener('click', (e) => e.preventDefault());
      document.body.append(other);
      other.click();
      expect(events.map((e) => e.type)).toEqual(['ps-tooltip:shown']);
    });

    test('a middle click on a card link is reported too', () => {
      const trigger = addCardTrigger();
      const events = recordEvents(trigger);
      open(trigger);
      card().querySelector('a').dispatchEvent(new MouseEvent('auxclick', { bubbles: true, button: 1 }));
      expect(events.map((e) => e.type)).toEqual(['ps-tooltip:shown', 'ps-tooltip:link']);
    });
  });

  describe('review round 2 (#6148)', () => {
    const pageKeydown = vi.fn();
    beforeEach(() => {
      pageKeydown.mockClear();
      document.addEventListener('keydown', pageKeydown);
    });
    afterEach(() => document.removeEventListener('keydown', pageKeydown));

    function hoverOpen(trigger) {
      vi.useFakeTimers();
      hover(trigger);
      vi.advanceTimersByTime(HOVER_DELAY);
      expect(isVisible()).toBe(true);
    }
    const tap = (target) => {
      pointer(target, 'pointerdown', 'touch');
      pointer(target, 'pointerup', 'touch');
    };
    /** A plain-tooltip trigger that can't take focus, like an info icon. */
    function addIconTrigger() {
      const el = document.createElement('span');
      el.setAttribute('data-ps-tooltip', 'About this');
      el._rect = { left: 100, top: 100, width: 20, height: 20 };
      document.body.append(el);
      return el;
    }

    test('a tap on a plain tooltip\'s icon still opens its tooltip', () => {
      vi.useFakeTimers();
      const icon = addIconTrigger();
      tap(icon);
      hover(icon);
      vi.advanceTimersByTime(HOVER_DELAY);
      expect(isVisible()).toBe(true);
    });

    test('a tap elsewhere closes a card the mouse opened', () => {
      const trigger = addCardTrigger();
      hoverOpen(trigger);
      tap(document.body);
      hover(document.body);
      vi.advanceTimersByTime(LEAVE_GRACE);
      expect(isVisible()).toBe(false);
    });

    test('a tap on a focusable card trigger opens no card through the focus it gives', () => {
      vi.useFakeTimers();
      const trigger = addCardTrigger();
      const events = recordEvents(trigger);
      tap(trigger);
      trigger.focus();
      hover(trigger);
      vi.advanceTimersByTime(HOVER_DELAY * 2);
      expect(isVisible()).toBe(false);
      expect(events).toEqual([]);
    });

    test('Escape from a card the mouse opened leaves focus where it was, off the trigger', () => {
      const trigger = addCardTrigger();
      hoverOpen(trigger);
      card().querySelector('summary').focus(); // A click on Credits, focus having been nowhere.
      keydown(document.activeElement, 'Escape');
      expect(document.activeElement).not.toBe(trigger);
    });

    test('a press on the card\'s text keeps it through one blur, not every later one', () => {
      const trigger = addCardTrigger();
      trigger.focus();
      pointer(card().querySelector('p'), 'pointerdown', 'mouse');
      trigger.blur();
      expect(isVisible()).toBe(true);
      trigger.focus();
      keydown(trigger, ' ');
      trigger.blur();
      expect(isVisible()).toBe(false);
    });

    test('a host close leaves keyboard focus free to open the card', () => {
      const trigger = addCardTrigger();
      hoverOpen(trigger);
      trigger.dispatchEvent(new CustomEvent('ps-tooltip:hide', { bubbles: true }));
      trigger.focus();
      expect(isVisible()).toBe(true);
    });

    test('a host close during a swap keeps shut the card the pointer is on', () => {
      const trigger = addCardTrigger();
      const neighbour = addCardTrigger({ left: 400, top: 340, width: 100, height: 30 });
      neighbour.innerHTML = '<span>icon</span><span>caption</span>';
      hoverOpen(trigger);
      hover(neighbour.firstElementChild);
      vi.advanceTimersByTime(80);
      document.body.dispatchEvent(new CustomEvent('ps-tooltip:hide', { bubbles: true }));
      hover(neighbour.lastElementChild);
      vi.advanceTimersByTime(HOVER_DELAY * 4);
      expect(isVisible()).toBe(false);
    });

    test('a pointer that leaves the page lifts a host close', () => {
      const trigger = addCardTrigger();
      hoverOpen(trigger);
      trigger.dispatchEvent(new CustomEvent('ps-tooltip:hide', { bubbles: true }));
      document.dispatchEvent(new MouseEvent('mouseleave'));
      hover(trigger);
      vi.advanceTimersByTime(HOVER_DELAY);
      expect(isVisible()).toBe(true);
    });

    test('a swap goes to the last trigger the pointer rested on, timed from reaching it', () => {
      const a = addCardTrigger();
      const b = addCardTrigger({ left: 400, top: 340, width: 100, height: 30 });
      const c = addCardTrigger({ left: 400, top: 380, width: 100, height: 30 });
      hoverOpen(a);
      hover(b);
      vi.advanceTimersByTime(100);
      hover(c);
      vi.advanceTimersByTime(HOVER_DELAY - 100);
      expect(a.hasAttribute('aria-describedby')).toBe(true);
      vi.advanceTimersByTime(100);
      expect(c.getAttribute('aria-describedby')).toContain('ps-tooltip-desc');
      expect(b.hasAttribute('aria-describedby')).toBe(false);
    });

    test('a touch\'s compatibility window runs from the finger lifting', () => {
      vi.useFakeTimers();
      const trigger = addCardTrigger();
      // A slow tap beside the trigger (on it, it would be a long-press).
      pointer(document.body, 'pointerdown', 'touch');
      vi.advanceTimersByTime(700);
      pointer(document.body, 'pointerup', 'touch');
      vi.advanceTimersByTime(300);
      hover(trigger);
      vi.advanceTimersByTime(HOVER_DELAY);
      expect(isVisible()).toBe(false);
    });

    test('only a middle click counts as a link click, not a right click', () => {
      const trigger = addCardTrigger();
      const events = recordEvents(trigger);
      open(trigger);
      card().querySelector('a').dispatchEvent(new MouseEvent('auxclick', { bubbles: true, button: 2 }));
      expect(events.map((e) => e.type)).toEqual(['ps-tooltip:shown']);
    });

    test('a repeated Escape with no card behind it reaches the page', () => {
      keydown(document.body, 'Escape', { repeat: true });
      expect(pageKeydown).toHaveBeenCalledTimes(1);
    });

    test('a card upgraded in place counts its time open from the upgrade', async () => {
      vi.useFakeTimers();
      const trigger = addHtmlTrigger({ left: 400, top: 300, width: 100, height: 30 }, 'Press C');
      const events = recordEvents(trigger);
      open(trigger);
      vi.advanceTimersByTime(1000);
      trigger.setAttribute('data-ps-tooltip-interactive', '');
      trigger.setAttribute('data-ps-tooltip-html', CARD_HTML);
      await vi.advanceTimersByTimeAsync(0);
      vi.advanceTimersByTime(500);
      keydown(trigger, 'Escape');
      expect(events.at(-1)).toMatchObject({ type: 'ps-tooltip:hidden', durationMs: 500 });
    });

    describe('Tab stops in disclosures', () => {
      function pinCard(html) {
        const trigger = addHtmlTrigger({ left: 400, top: 300, width: 100, height: 30 }, html,
          { 'data-ps-tooltip-interactive': '' });
        trigger.focus();
        keydown(trigger, 'ArrowUp', { altKey: true });
        return trigger;
      }

      test('a summary inside a closed disclosure is no stop', () => {
        const trigger = pinCard('<div><a id="first" href="https://example.org/1">One</a>'
          + '<details><summary>Outer</summary><details><summary id="inner">Inner</summary></details></details></div>');
        card().querySelector('summary').focus();
        expect(keydown(document.activeElement, 'Tab').defaultPrevented).toBe(true);
        expect(document.activeElement).toBe(trigger);
      });

      test('a link inside a summary is a stop', () => {
        pinCard('<div><details><summary id="s">Credits <a id="in" href="https://example.org/s">src</a></summary>'
          + '<p>x</p></details></div>');
        card().querySelector('summary').focus();
        expect(keydown(document.activeElement, 'Tab').defaultPrevented).toBe(false);
      });
    });
  });

  describe('closing check (#6148)', () => {
    test('a plain pinnable card pinned with the mouse hands focus back to its trigger on Escape', () => {
      // As term.scala.html renders a glossary term: a pinnable trigger that never opted in to the interactive mode.
      const trigger = addHtmlTrigger({ left: 400, top: 300, width: 100, height: 30 },
        'Definition <a id="more" href="https://example.org/x">more</a>',
        { role: 'button', tabindex: '0', 'aria-haspopup': 'dialog', 'data-ps-tooltip-pinnable': '' });
      pointer(trigger, 'pointerdown', 'mouse');
      trigger.focus();
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
      expect(card().classList.contains('ps-tooltip--pinned')).toBe(true);
      pointer(card(), 'pointerdown', 'mouse'); // A press on the card's text,
      card().focus(); // which focuses the pinned card itself.
      keydown(card(), 'Escape');

      expect(isVisible()).toBe(false);
      expect(document.activeElement).toBe(trigger);
    });

    test('a listener on a card\'s close can open and close another card in the same task', () => {
      const first = addCardTrigger();
      const second = addCardTrigger({ left: 400, top: 340, width: 100, height: 30 });
      first.addEventListener('ps-tooltip:hidden', () => {
        second.focus(); // Opens the second card...
        second.blur(); // ...and closes it again, both while the first card's close is being reported.
      }, { once: true });
      first.focus();
      keydown(first, 'Escape');

      expect(isVisible()).toBe(false);
      expect(second.hasAttribute('aria-describedby')).toBe(false);
    });

    describe('a pinned card holding focus reports how it closed, not the blur its unpinning causes', () => {
      // Chromium blurs a focused element the moment its tabindex goes, which unpin() does; jsdom doesn't, so the
      // spec does it the way Chromium would.
      const removeAttribute = Element.prototype.removeAttribute;
      beforeEach(() => {
        Element.prototype.removeAttribute = function (name) {
          removeAttribute.call(this, name);
          if (name === 'tabindex' && document.activeElement === this) this.blur();
        };
      });
      afterEach(() => {
        Element.prototype.removeAttribute = removeAttribute;
      });

      test.each([
        ['escape', () => keydown(card(), 'Escape')],
        ['outside', () => pointer(document.body, 'pointerdown', 'mouse')],
        ['closed', (t) => t.dispatchEvent(new CustomEvent('ps-tooltip:hide', { bubbles: true }))],
      ])('closed by %s', (via, closeIt) => {
        const trigger = addCardTrigger();
        const events = recordEvents(trigger);
        trigger.focus();
        keydown(trigger, 'ArrowUp', { altKey: true }); // Focus is now on the card itself.
        expect(document.activeElement).toBe(card());
        closeIt(trigger);

        expect(events.filter((e) => e.type === 'ps-tooltip:hidden').map((e) => e.via)).toEqual([via]);
      });
    });
  });

  test('an image landing places the card again without re-rendering it, so a focused link stays put', () => {
    const complete = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'complete');
    Object.defineProperty(HTMLImageElement.prototype, 'complete', { configurable: true, get: () => false });
    try {
      const trigger = addCardTrigger();
      const c = open(trigger);
      const link = c.querySelector('a');
      cardHeight = 200;
      c.querySelector('img').dispatchEvent(new Event('load'));

      expect(c.querySelector('a')).toBe(link);
      expect(c.style.top).toBe(`${300 - 200 - TRIGGER_GAP}px`);
    } finally {
      Object.defineProperty(HTMLImageElement.prototype, 'complete', complete);
    }
  });
});
