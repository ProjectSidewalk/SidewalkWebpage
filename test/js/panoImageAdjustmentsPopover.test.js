/**
 * Tests for PanoImageAdjustmentsPopover (frontend/js/common/PanoImageAdjustmentsPopover.js), the slider panel behind
 * the Image pill on Explore (#3136) and desktop Validate (#5501).
 *
 * Pins the contract the page relies on: the trigger's ARIA state, sliders taking their range from the model's SPECS
 * rather than the markup, `input` applying and `change` (release) being the one that logs, the Reset button's
 * enabled state and the trigger's active dot tracking "anything off default", the open/close hooks that Explore uses
 * to suspend its keyboard shortcuts, light dismiss via Escape and outside clicks, the trigger named as the popover's
 * source (focus order), and the screen-reader text that stands in for the active dot. jsdom implements neither the
 * Popover API nor `:popover-open`, so the test stands up showPopover/hidePopover the way panoInfoViewLink.test.js does.
 */

import { loadModules, mockModule } from './loader.js';

const i18next = { t: vi.fn((k) => `t(${k})`) };
mockModule('i18next', () => ({ default: i18next }));

// The parts of app/views/common/panoImageAdjustments.scala.html and the Explore pill the class actually reads.
const MARKUP = `
<div id="street-view-holder">
  <button type="button" id="explore-control-image" class="pano-overlay-button">
    <img alt=""><span>Image</span>
  </button>
  <div id="pano"></div>
</div>
<div id="pano-image-adjustments" popover="manual">
  <button type="button" data-action="close"></button>
  <output data-adjust-value="shadows"></output>
  <input type="range" data-adjust="shadows">
  <output data-adjust-value="brightness"></output>
  <input type="range" data-adjust="brightness">
  <output data-adjust-value="contrast"></output>
  <input type="range" data-adjust="contrast">
  <button type="button" data-action="reset"></button>
</div>`;

let PanoImageAdjustments;
let PanoImageAdjustmentsPopover;

function memoryStorage() {
  const data = {};
  return { getItem: (k) => (k in data ? data[k] : null), setItem: (k, v) => { data[k] = String(v); }, data };
}

let button;
let popover;
let pano;
let model;
let hooks;
let shown;

/** Builds the panel over fresh markup, with Popover API stubs that record their state in `shown`. */
function mount(extraHooks = {}, modelOptions = {}) {
  document.body.innerHTML = MARKUP;
  button = document.getElementById('explore-control-image');
  popover = document.getElementById('pano-image-adjustments');
  pano = document.getElementById('pano');
  shown = false;
  popover.showPopover = vi.fn(() => { shown = true; });
  popover.hidePopover = vi.fn(() => { shown = false; });
  model = new PanoImageAdjustments(pano, memoryStorage(), modelOptions);
  hooks = { onOpen: vi.fn(), onClose: vi.fn(), onChange: vi.fn(), onReset: vi.fn(), ...extraHooks };
  return new PanoImageAdjustmentsPopover(model, button, popover, hooks);
}

const slider = (key) => popover.querySelector(`[data-adjust="${key}"]`);
const output = (key) => popover.querySelector(`[data-adjust-value="${key}"]`);
const fire = (el, type) => el.dispatchEvent(new Event(type, { bubbles: true }));

beforeAll(async () => {
  ({ PanoImageAdjustments, PanoImageAdjustmentsPopover } = await loadModules(
    'frontend/js/common/PanoImageAdjustments.js', 'frontend/js/common/PanoImageAdjustmentsPopover.js'));
});

describe('setup', () => {
  test('hides a control the model doesn\'t offer and opens on the first one it does (#5683)', () => {
    mount({}, { shadows: false });
    expect(slider('shadows').classList.contains('ps-hidden')).toBe(true);
    expect(slider('brightness').classList.contains('ps-hidden')).toBe(false);
    button.click();
    expect(document.activeElement).toBe(slider('brightness'));
    button.click(); // Closed again: an open panel's document listeners would outlive this test's markup.
  });

  test('gives the trigger the disclosure ARIA and sliders their range from SPECS', () => {
    mount();
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(button.getAttribute('aria-controls')).toBe('pano-image-adjustments');
    expect(button.getAttribute('aria-haspopup')).toBe('dialog');
    expect([slider('shadows').min, slider('shadows').max, slider('shadows').step]).toEqual(['0', '100', '1']);
    expect([slider('brightness').min, slider('brightness').max]).toEqual(['50', '200']);
    expect([slider('contrast').min, slider('contrast').max]).toEqual(['50', '150']);
  });

  test('renders the model\'s current state, including a persisted non-default one', () => {
    document.body.innerHTML = MARKUP;
    const storage = memoryStorage();
    storage.data.panoImageAdjustments = JSON.stringify({ v: 1, shadows: 30, brightness: 100, contrast: 100 });
    const m = new PanoImageAdjustments(document.getElementById('pano'), storage);
    const b = document.getElementById('explore-control-image');
    const p = document.getElementById('pano-image-adjustments');
    new PanoImageAdjustmentsPopover(m, b, p);
    expect(p.querySelector('[data-adjust="shadows"]').value).toBe('30');
    expect(p.querySelector('[data-adjust-value="shadows"]').textContent).toBe('+30');
    expect(p.querySelector('[data-action="reset"]').disabled).toBe(false);
    expect(b.classList.contains('pano-overlay-button--active')).toBe(true);
  });

  test('a page that gives no hooks can still move a slider and reset', () => {
    document.body.innerHTML = MARKUP;
    const m = new PanoImageAdjustments(document.getElementById('pano'), memoryStorage());
    const p = document.getElementById('pano-image-adjustments');
    new PanoImageAdjustmentsPopover(m, document.getElementById('explore-control-image'), p);
    const shadows = p.querySelector('[data-adjust="shadows"]');
    shadows.value = '40';
    fire(shadows, 'input');
    fire(shadows, 'change');
    expect(m.get('shadows')).toBe(40);

    p.querySelector('[data-action="reset"]').click();
    expect(m.isDefault()).toBe(true);
  });

  test('survives a missing popover element without wiring anything', () => {
    document.body.innerHTML = '<button id="explore-control-image"></button><div id="pano"></div>';
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const m = new PanoImageAdjustments(document.getElementById('pano'), memoryStorage());
    expect(() => new PanoImageAdjustmentsPopover(m, document.getElementById('explore-control-image'), null))
      .not.toThrow();
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  test('reports closed rather than throwing when the trigger is missing (KeyboardManager asks on every key)', () => {
    document.body.innerHTML = MARKUP;
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const m = new PanoImageAdjustments(document.getElementById('pano'), memoryStorage());
    const p = document.getElementById('pano-image-adjustments');
    const panel = new PanoImageAdjustmentsPopover(m, null, p);
    expect(panel.isOpen()).toBe(false);
    err.mockRestore();
  });
});

describe('open and close', () => {
  test('opening an open panel, or closing a closed one, tells the hooks nothing', () => {
    const panel = mount();
    panel.close();
    expect(hooks.onClose).not.toHaveBeenCalled();
    panel.open();
    panel.open();
    expect(hooks.onOpen).toHaveBeenCalledTimes(1);
    expect(popover.showPopover).toHaveBeenCalledTimes(1);
    panel.close(); // Left open, its page-wide click listener would close it under the next test.
  });

  test('the trigger toggles the popover, ARIA state and the hooks', () => {
    const panel = mount();
    button.click();
    expect(shown).toBe(true);
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(panel.isOpen()).toBe(true);
    expect(hooks.onOpen).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(slider('shadows'));

    button.click();
    expect(shown).toBe(false);
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(hooks.onClose).toHaveBeenCalledTimes(1);
    expect(hooks.onClose).toHaveBeenCalledWith('toggle');
    expect(document.activeElement).toBe(button);
  });

  test('names the trigger as the popover\'s source, so focus order runs from the pill into the panel', () => {
    mount();
    button.click();
    expect(popover.showPopover).toHaveBeenCalledWith({ source: button });
    // Left open, this instance's document listeners would close it on the next test's clicks and flip `shown`.
    button.click();
  });

  test('a click on the trigger\'s own icon counts as the trigger, not as outside', () => {
    mount();
    button.querySelector('img').click();
    expect(shown).toBe(true);
    button.querySelector('span').click();
    expect(shown).toBe(false);
    expect(hooks.onClose).toHaveBeenCalledTimes(1);
  });

  test('Escape closes it and is stopped before the page sees it, keyup included', () => {
    mount();
    button.click();
    const pageSawDown = vi.fn();
    const pageSawUp = vi.fn();
    window.addEventListener('keydown', pageSawDown);
    window.addEventListener('keyup', pageSawUp);
    const slider = popover.querySelector('[data-adjust="shadows"]');
    slider.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(shown).toBe(false);
    expect(hooks.onClose).toHaveBeenCalledWith('escape');
    expect(pageSawDown).not.toHaveBeenCalled();
    // Explore's "back to Walk" shortcut fires on keyup, after the panel has re-enabled shortcuts: the keyup that
    // belongs to the closing keydown must not reach it.
    button.dispatchEvent(new KeyboardEvent('keyup', { key: 'Escape', bubbles: true }));
    expect(pageSawUp).not.toHaveBeenCalled();
    // Only that one keyup; the next Escape is the page's again.
    button.dispatchEvent(new KeyboardEvent('keyup', { key: 'Escape', bubbles: true }));
    expect(pageSawUp).toHaveBeenCalledTimes(1);
    window.removeEventListener('keydown', pageSawDown);
    window.removeEventListener('keyup', pageSawUp);

    // Escape with the panel closed is left alone for whoever else wants it.
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(hooks.onClose).toHaveBeenCalledTimes(1);
  });

  test('Tab leaving the panel closes it; moving focus within it does not', () => {
    mount();
    button.click();
    const shadows = popover.querySelector('[data-adjust="shadows"]');
    const contrast = popover.querySelector('[data-adjust="contrast"]');
    shadows.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: contrast }));
    expect(shown).toBe(true);
    shadows.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: button }));
    expect(shown).toBe(true);
    shadows.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: pano }));
    expect(shown).toBe(false);
    expect(hooks.onClose).toHaveBeenCalledWith('focusout');
  });

  test('Shift+Tab out from the trigger closes it, since the trigger is the popover\'s source', () => {
    mount();
    button.click();
    button.focus();
    button.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: slider('contrast') }));
    expect(shown).toBe(true);
    button.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }));
    expect(shown).toBe(true);
    button.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: pano }));
    expect(shown).toBe(false);
    expect(hooks.onClose).toHaveBeenCalledWith('focusout');
  });

  test('a window resize repositions an open panel', () => {
    mount();
    button.click();
    popover.style.top = '';
    popover.style.left = '';
    window.dispatchEvent(new Event('resize'));
    expect(popover.style.top).not.toBe('');
    expect(popover.style.left).not.toBe('');
    button.click();
    popover.style.top = '';
    window.dispatchEvent(new Event('resize'));
    expect(popover.style.top).toBe('');
  });

  test('a click outside closes it; a click inside does not', () => {
    mount();
    button.click();
    slider('contrast').click();
    expect(shown).toBe(true);
    pano.click();
    expect(shown).toBe(false);
    expect(hooks.onClose).toHaveBeenCalledWith('outside');
  });

  test('the close button closes it', () => {
    mount();
    button.click();
    popover.querySelector('[data-action="close"]').click();
    expect(shown).toBe(false);
    expect(hooks.onClose).toHaveBeenCalledWith('close');
  });

  test('falls back to the hidden attribute where the Popover API is missing, hiding it from Tab until opened', () => {
    document.body.innerHTML = MARKUP;
    const p = document.getElementById('pano-image-adjustments');
    const m = new PanoImageAdjustments(document.getElementById('pano'), memoryStorage());
    const b = document.getElementById('explore-control-image');
    new PanoImageAdjustmentsPopover(m, b, p);
    expect(p.hasAttribute('hidden')).toBe(true);
    b.click();
    expect(p.hasAttribute('hidden')).toBe(false);
    b.click();
    expect(p.hasAttribute('hidden')).toBe(true);
  });
});

describe('sliders', () => {
  test('input applies to the pano immediately and updates the readout; change is what logs', () => {
    mount();
    const s = slider('brightness');
    s.value = '140';
    fire(s, 'input');
    expect(model.get('brightness')).toBe(140);
    expect(pano.style.filter).toBe('brightness(1.4)');
    expect(output('brightness').textContent).toBe('140%');
    expect(s.getAttribute('aria-valuetext')).toBe('140%');
    expect(hooks.onChange).not.toHaveBeenCalled();

    fire(s, 'change');
    expect(hooks.onChange).toHaveBeenCalledTimes(1);
    expect(hooks.onChange).toHaveBeenCalledWith({ shadows: 0, brightness: 140, contrast: 100 });
  });

  test('the shadows readout is a signed strength', () => {
    mount();
    const s = slider('shadows');
    s.value = '45';
    fire(s, 'input');
    expect(output('shadows').textContent).toBe('+45');
    s.value = '0';
    fire(s, 'input');
    expect(output('shadows').textContent).toBe('0');
  });

  test('Reset is disabled at defaults, enabled once anything moves, and the trigger shows the active dot', () => {
    mount();
    const reset = popover.querySelector('[data-action="reset"]');
    expect(reset.disabled).toBe(true);
    expect(button.classList.contains('pano-overlay-button--active')).toBe(false);

    const s = slider('contrast');
    s.value = '120';
    fire(s, 'input');
    expect(reset.disabled).toBe(false);
    expect(button.classList.contains('pano-overlay-button--active')).toBe(true);

    s.value = '100';
    fire(s, 'input');
    expect(reset.disabled).toBe(true);
    expect(button.classList.contains('pano-overlay-button--active')).toBe(false);
  });

  test('Reset returns every slider and the pano to default and logs once', () => {
    mount();
    button.click();
    for (const [key, value] of [['shadows', '70'], ['brightness', '160'], ['contrast', '60']]) {
      slider(key).value = value;
      fire(slider(key), 'input');
    }
    expect(pano.style.filter).toBe('url("#ps-pano-tone-curve") brightness(1.6) contrast(0.6)');

    popover.querySelector('[data-action="reset"]').click();
    expect(model.isDefault()).toBe(true);
    expect(pano.style.filter).toBe('');
    expect(slider('shadows').value).toBe('0');
    expect(slider('brightness').value).toBe('100');
    expect(slider('contrast').value).toBe('100');
    expect(hooks.onReset).toHaveBeenCalledTimes(1);
    expect(hooks.onChange).not.toHaveBeenCalled();
    // Reset keeps the panel open with focus on a slider, so the next nudge is one keypress away.
    expect(shown).toBe(true);
    expect(document.activeElement).toBe(slider('shadows'));
  });

  test('a model change from elsewhere is reflected in the sliders', () => {
    mount();
    model.set('brightness', 75);
    expect(slider('brightness').value).toBe('75');
    expect(output('brightness').textContent).toBe('75%');
  });
});

describe('screen-reader active state', () => {
  const activeText = () => button.querySelectorAll('.sr-only');

  test('adds one hidden sr-only span to the trigger at defaults', () => {
    mount();
    expect(activeText()).toHaveLength(1);
    expect(activeText()[0].hidden).toBe(true);
  });

  test('announces the translated active text while a filter is in force, and hides it again on reset', () => {
    mount();
    model.set('contrast', 120);
    expect(activeText()[0].hidden).toBe(false);
    expect(activeText()[0].textContent).toBe(' t(common:image-adjustments.active-sr)');
    expect(i18next.t).toHaveBeenCalledWith('common:image-adjustments.active-sr');
    model.reset();
    expect(activeText()[0].hidden).toBe(true);
  });

  test('reuses a span already in the trigger instead of adding a second', () => {
    document.body.innerHTML = MARKUP;
    const b = document.getElementById('explore-control-image');
    b.insertAdjacentHTML('beforeend', '<span class="sr-only pano-image-adjustments-active-text" hidden></span>');
    const m = new PanoImageAdjustments(document.getElementById('pano'), memoryStorage());
    new PanoImageAdjustmentsPopover(m, b, document.getElementById('pano-image-adjustments'));
    expect(b.querySelectorAll('.sr-only')).toHaveLength(1);
  });
});

describe('placement', () => {
  // jsdom lays nothing out, so the trigger and panel report fixed boxes; the window is jsdom's 1024 x 768.
  const POP = { width: 200, height: 150 };

  /** Mounts with the given hooks and a trigger box at (left, top), 80 x 30. */
  function mountAt(left, top, extraHooks) {
    const panel = mount(extraHooks);
    button.getBoundingClientRect = () => ({ left, top, right: left + 80, bottom: top + 30, width: 80, height: 30 });
    popover.getBoundingClientRect = () => ({ left: 0, top: 0, right: POP.width, bottom: POP.height, ...POP });
    return panel;
  }

  /** Opens the panel and returns where it was placed, closing it again so no listener outlives the test. */
  function placed() {
    button.click();
    const at = { left: popover.style.left, top: popover.style.top };
    button.click();
    return at;
  }

  test('defaults to the right of the trigger, top-aligned', () => {
    mountAt(100, 50);
    expect(placed()).toEqual({ left: '186px', top: '50px' });
  });

  test('below puts it under the trigger, left-aligned', () => {
    mountAt(100, 50, { placement: 'below' });
    expect(placed()).toEqual({ left: '100px', top: '86px' });
  });

  test('below falls back to the right when there is no room under the trigger, clamped to the viewport', () => {
    mountAt(100, 700, { placement: 'below' });
    expect(placed()).toEqual({ left: '186px', top: '610px' });
  });

  test('goes above rather than over the trigger when there is no room below or beside it (#6248)', () => {
    mountAt(900, 700, { placement: 'below' });
    expect(placed()).toEqual({ left: '816px', top: '544px' });
    mountAt(900, 700, { placement: 'right' });
    expect(placed()).toEqual({ left: '816px', top: '544px' });
  });

  test('stays below wherever it fits, however much room there is above (#6248)', () => {
    mountAt(100, 500, { placement: 'below' });
    expect(placed()).toEqual({ left: '100px', top: '536px' });
  });

  test('is cut to the roomier side of the trigger, and scrolls, when it fits on none (#6248)', () => {
    const tall = () => {
      popover.getBoundingClientRect = () => ({ left: 0, top: 0, right: 200, bottom: 400, width: 200, height: 400 });
    };
    mountAt(900, 350, { placement: 'below' }); // 336 above, 374 below.
    tall();
    expect(placed()).toEqual({ left: '816px', top: '386px' });
    expect(popover.style.maxHeight).toBe('374px');

    mountAt(900, 400, { placement: 'below' }); // 386 above, 324 below.
    tall();
    expect(placed()).toEqual({ left: '816px', top: '8px' });
    expect(popover.style.maxHeight).toBe('386px');
  });

  test('gets its full height back once it fits again (#6248)', () => {
    mountAt(100, 50, { placement: 'below' });
    popover.style.maxHeight = '90px';
    expect(placed()).toEqual({ left: '100px', top: '86px' });
    expect(popover.style.maxHeight).toBe('');
  });

  test('stays in the window when its trigger has scrolled out of the bottom (#6248)', () => {
    mountAt(900, 800, { placement: 'below' });
    expect(placed()).toEqual({ left: '816px', top: '610px' });
  });

  test('right falls back to below when there is no room beside the trigger', () => {
    mountAt(900, 50, { placement: 'right' });
    expect(placed()).toEqual({ left: '816px', top: '86px' });
  });

  test('a placement function is asked on every open, so a layout change is followed', () => {
    let side = 'below';
    const placement = vi.fn(() => side);
    mountAt(100, 50, { placement });
    expect(placed()).toEqual({ left: '100px', top: '86px' });
    side = 'right';
    expect(placed()).toEqual({ left: '186px', top: '50px' });
    expect(placement).toHaveBeenCalledTimes(2);
  });
});

describe('a pill that scrolls (#6248)', () => {
  test('the panel follows it when a container around it scrolls, only while open and only when asked to', () => {
    const scroller = document.createElement('div');
    let top = 100;
    const pillBox = () => ({ left: 300, right: 380, top, bottom: top + 30, width: 80, height: 30 });
    mount({ placement: 'below', followScroll: true });
    document.body.append(scroller);
    button.getBoundingClientRect = pillBox;
    button.click();
    expect(popover.style.top).toBe('136px');
    top = 50;
    scroller.dispatchEvent(new Event('scroll')); // Doesn't bubble, as a real one doesn't.
    expect(popover.style.top).toBe('86px');
    top = 40;
    popover.dispatchEvent(new Event('scroll')); // Its own contents scrolling moves nothing.
    expect(popover.style.top).toBe('86px');
    button.click();
    top = 20;
    scroller.dispatchEvent(new Event('scroll'));
    expect(popover.style.top).toBe('86px');

    mount({ placement: 'below' });
    button.getBoundingClientRect = pillBox;
    button.click();
    popover.style.top = '';
    window.dispatchEvent(new Event('scroll'));
    expect(popover.style.top).toBe('');
    button.click();
  });
});

describe('Escape in a native dialog (#6248)', () => {
  test('the Escape that closes the panel is cancelled, so a <dialog> around it stays open; the next one is not', () => {
    mount();
    button.click();
    const press = () => {
      const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      document.body.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(press()).toBe(true);
    expect(shown).toBe(false);
    expect(press()).toBe(false);
  });
});
