/**
 * Tests for the image adjustments on the label card (#6248, frontend/js/common/label-detail/LabelDetail.js): what the
 * filter goes on, whose key presses are whose while the panel is open, what is logged, when the Image pill shows, and
 * which side of the imagery it sits on. The panel itself is panoImageAdjustmentsPopover.test.js's subject.
 */

import { flush, labelMeta, logged, mountCard } from './support/labelDetailHarness.js';

const STORAGE_KEY = 'panoImageAdjustments';
const store = (values) => window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ v: 1, ...values }));

/** Mounts a card with the pill and panel, plus the lookups these tests share. */
async function mountAdjustable(opts = {}) {
  const mounted = await mountCard({ withPaging: true, imageAdjustments: true, ...opts });
  const { q } = mounted;
  return {
    ...mounted,
    pill: q('.label-detail__image-adjust'),
    panel: q('.pano-image-adjustments'),
    slider: (key) => q(`[data-adjust="${key}"]`),
    isOpen: () => q('.label-detail__image-adjust').getAttribute('aria-expanded') === 'true',
  };
}

/** Moves a slider and lets go, as a drag does. */
function drag(slider, value) {
  slider.value = String(value);
  slider.dispatchEvent(new Event('input', { bubbles: true }));
  slider.dispatchEvent(new Event('change', { bubbles: true }));
}

/**
 * Presses a key on whatever has focus.
 * @param {{key: string, code: string}} init
 * @returns {KeyboardEvent} The dispatched event.
 */
function press(init) {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  document.activeElement.dispatchEvent(event);
  return event;
}
const ARROW_RIGHT = { key: 'ArrowRight', code: 'ArrowRight' };
const KEY_A = { key: 'a', code: 'KeyA' };

const adjustmentEvents = () => logged().filter((event) => event.includes('ImageAdjustments'));

/** @type {?object} The card a test left its panel open on, closed after it: the panel listens page-wide. */
let mounted = null;

beforeEach(() => window.localStorage.clear());
afterEach(() => {
  mounted?.detail.saveOpenEdits();
  mounted = null;
});

describe('what is adjusted', () => {
  test('stored settings are on each piece of imagery from the start, and on nothing around it', async () => {
    store({ shadows: 0, brightness: 140, contrast: 100 });
    mounted = await mountAdjustable();
    const { panoManager, q, pill } = mounted;

    expect(panoManager.imagery.map((el) => el.style.filter)).toEqual(Array(3).fill('brightness(1.4)'));
    expect(q('.label-detail__pano').style.filter).toBe('');
    expect(pill.classList.contains('pano-overlay-button--active')).toBe(true);
  });

  test('a card without the pill still works, and is left unadjusted', async () => {
    store({ shadows: 0, brightness: 140, contrast: 100 });
    mounted = await mountCard();
    await mounted.show();
    expect(mounted.panoManager.imagery.map((el) => el.style.filter)).toEqual(['', '', '']);
    expect(adjustmentEvents()).toEqual([]);
  });
});

describe('the keyboard', () => {
  test('is the panel\'s while it is open, wherever the focus is, and the card\'s again after', async () => {
    mounted = await mountAdjustable();
    const { q, pill, slider, show } = mounted;
    await show();
    const next = vi.fn();
    const agree = vi.fn();
    q('.label-detail__paging--next').addEventListener('click', next);
    // Ahead of the card's own handler, so no vote is sent.
    q('.label-detail__pano-wrap').addEventListener('click', (e) => {
      if (!e.target.closest('.label-detail__pano-overlay-button--agree')) return;
      e.stopPropagation();
      agree();
    }, { capture: true });

    pill.click();
    drag(slider('shadows'), 40); // Reset takes no focus until something has moved.
    q('[data-action="reset"]').focus();
    press(ARROW_RIGHT);
    document.activeElement.blur();
    expect(document.activeElement).toBe(document.body);
    press(ARROW_RIGHT);
    q('[data-action="close"]').focus();
    press(KEY_A);
    expect(next).not.toHaveBeenCalled();
    expect(agree).not.toHaveBeenCalled();

    q('[data-action="close"]').click();
    press(ARROW_RIGHT);
    press(KEY_A);
    expect(next).toHaveBeenCalledTimes(1);
    expect(agree).toHaveBeenCalledTimes(1);
  });

  test('Escape closes the panel and is cancelled, so the card around it stays open', async () => {
    mounted = await mountAdjustable();
    await mounted.show();
    mounted.pill.click();
    expect(press({ key: 'Escape', code: 'Escape' }).defaultPrevented).toBe(true);
    expect(mounted.isOpen()).toBe(false);
  });
});

describe('what is logged', () => {
  test('opening, each slider release, resetting and closing', async () => {
    mounted = await mountAdjustable();
    const { pill, slider, q, show } = mounted;
    await show();
    pill.click();
    drag(slider('shadows'), 40);
    drag(slider('contrast'), 120);
    q('[data-action="reset"]').click();
    q('[data-action="close"]').click();
    expect(adjustmentEvents()).toEqual([
      'Click_module=LabelDetail_action=ImageAdjustmentsOpen_labelId=42',
      'Click_module=LabelDetail_action=ImageAdjustmentsChange_shadows=40_brightness=100_contrast=100_labelId=42',
      'Click_module=LabelDetail_action=ImageAdjustmentsChange_shadows=40_brightness=100_contrast=120_labelId=42',
      'Click_module=LabelDetail_action=ImageAdjustmentsReset_labelId=42',
      'Click_module=LabelDetail_action=ImageAdjustmentsClose_via=close_labelId=42',
    ]);
  });

  test('a panel closed by paging on is logged under the label it was opened on', async () => {
    mounted = await mountAdjustable();
    const { pill, q, show, detail, isOpen } = mounted;
    await show({ label_id: 1 });
    q('.label-detail__paging--next').addEventListener('click', () => {
      detail.showLabel(labelMeta({ label_id: 2 }), 'TestSource');
    });
    pill.click();
    q('.label-detail__paging--next').click();
    await flush();
    expect(isOpen()).toBe(false);
    expect(adjustmentEvents()).toEqual([
      'Click_module=LabelDetail_action=ImageAdjustmentsOpen_labelId=1',
      'Click_module=LabelDetail_action=ImageAdjustmentsClose_via=outside_labelId=1',
    ]);
  });

  test('a panel opened while its label is still loading is logged under that label, not the last one', async () => {
    const answers = {};
    const pending = (id) => () => new Promise((resolve) => { answers[id] = resolve; });
    mounted = await mountAdjustable({ routes: { 'GET /label/id/7': pending(7), 'GET /label/id/8': pending(8) } });
    const { detail, pill } = mounted;
    for (const id of [7, 8]) {
      const shown = detail.showLabel(id, 'TestSource');
      await flush();
      pill.click();
      answers[id](labelMeta({ label_id: id }));
      await shown;
      pill.click();
    }
    expect(adjustmentEvents()).toEqual([7, 8].flatMap((id) => [
      `Click_module=LabelDetail_action=ImageAdjustmentsOpen_labelId=${id}`,
      `Click_module=LabelDetail_action=ImageAdjustmentsClose_via=toggle_labelId=${id}`,
    ]));
  });

  test('a label that fails to load leaves the panel logged under the one still shown', async () => {
    vi.stubGlobal('alert', vi.fn());
    const answers = {};
    const pending = (id) => () => new Promise((resolve, reject) => { answers[id] = { resolve, reject }; });
    mounted = await mountAdjustable({ routes: {
      'GET /label/id/8': () => Promise.reject(new Error('offline')),
      'GET /label/id/9': { status: 404, body: {} },
      'GET /label/id/10': pending(10),
      'GET /label/id/11': pending(11),
    } });
    const { detail, pill, show } = mounted;
    await show({ label_id: 7 });
    for (const id of [8, 9]) {
      await expect(detail.showLabel(id, 'TestSource')).rejects.toThrow();
      pill.click();
      pill.click();
    }
    expect(adjustmentEvents().map((event) => event.split('_labelId=')[1])).toEqual(['7', '7', '7', '7']);

    // A late failure of a label already paged past says nothing about the one being loaded now.
    const late = detail.showLabel(10, 'TestSource');
    detail.showLabel(11, 'TestSource');
    await flush();
    answers[10].reject(new Error('offline'));
    await expect(late).rejects.toThrow('offline');
    pill.click();
    expect(adjustmentEvents().at(-1)).toBe('Click_module=LabelDetail_action=ImageAdjustmentsOpen_labelId=11');
  });

  test('a host closing the card closes the panel, and says so', async () => {
    mounted = await mountAdjustable();
    await mounted.show();
    mounted.pill.click();
    mounted.detail.saveOpenEdits();
    expect(mounted.isOpen()).toBe(false);
    expect(adjustmentEvents().at(-1))
      .toBe('Click_module=LabelDetail_action=ImageAdjustmentsClose_via=host_labelId=42');
  });

  test('settings carried in from another page are logged once, with the first label\'s id', async () => {
    store({ shadows: 30, brightness: 110, contrast: 100 });
    let answer;
    mounted = await mountAdjustable({
      routes: { 'GET /label/id/7': () => new Promise((resolve) => { answer = resolve; }) },
    });
    const { detail, slider, show } = mounted;
    const shown = detail.showLabel(7, 'TestSource');
    await flush();
    expect(adjustmentEvents(), 'logged before the label is known').toEqual([]);
    // Moved while the label loads: what was carried in is still what the page opened with.
    drag(slider('shadows'), 60);
    answer(labelMeta({ label_id: 7 }));
    await shown;
    await show({ label_id: 8 });
    expect(adjustmentEvents().filter((event) => event.includes('Restored'))).toEqual([
      'LabelDetail_ImageAdjustmentsRestored_shadows=30_brightness=110_contrast=100_labelId=7',
    ]);
  });

  test('a page opened at the defaults logs nothing carried in, even once something is adjusted', async () => {
    mounted = await mountAdjustable();
    const { pill, slider, show } = mounted;
    await show({ label_id: 1 });
    pill.click();
    drag(slider('shadows'), 40);
    await show({ label_id: 2 });
    expect(adjustmentEvents().filter((event) => event.includes('Restored'))).toEqual([]);
  });
});

describe('when the pill shows', () => {
  test('not on a label with no imagery to adjust; the next label brings it back', async () => {
    mounted = await mountAdjustable();
    const { pill, show } = mounted;
    await show({}, false);
    expect(pill.hidden).toBe(true);
    await show({ label_id: 43 });
    expect(pill.hidden).toBe(false);
  });

  test('not on a deleted label, whose panel closes, though its imagery stays adjusted', async () => {
    store({ shadows: 0, brightness: 140, contrast: 100 });
    mounted = await mountAdjustable();
    const { pill, show, isOpen, panoManager } = mounted;
    await show();
    pill.click();
    await show({ label_id: 43, deleted: true });
    expect(isOpen()).toBe(false);
    expect(pill.hidden).toBe(true);
    expect(panoManager.imagery[0].style.filter).toBe('brightness(1.4)');
  });
});

test('the panel opens just below the pill, and stays with it as the card scrolls', async () => {
  mounted = await mountAdjustable();
  const { pill, panel } = mounted;
  let top = 100;
  pill.getBoundingClientRect = () => ({ left: 120, right: 200, top, bottom: top + 32, width: 80, height: 32 });
  pill.click();
  expect([panel.style.left, panel.style.top]).toEqual(['120px', '138px']);

  top = 60;
  pill.parentElement.dispatchEvent(new Event('scroll')); // Doesn't bubble, as a real one doesn't.
  expect(panel.style.top).toBe('98px');
});

describe('which side the pill sits on', () => {
  const RIGHT = 'label-detail__image-adjust--right';
  const COMPACT = 'label-detail__image-adjust--compact';

  /**
   * Mounts a card whose sizes the test sets, since jsdom lays nothing out.
   * @param {{wrap: number, hide: number, counter: number, pill?: number}} sizes - Widths in px, read live; a counter
   *     of 0 is a hidden one. The pill is 80 with its word and 36 without.
   * @returns {Promise<() => string[]>} Re-fits as a resize would and returns the pill's placement classes.
   */
  async function mountSized(sizes) {
    const callbacks = [];
    const observed = [];
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb) { callbacks.push(cb); }
      observe(el) { observed.push(el); }
    });
    mounted = await mountAdjustable();
    const { q, pill } = mounted;
    const size = (el, prop, get) => Object.defineProperty(el, prop, { configurable: true, get });
    size(q('.label-detail__pano-wrap'), 'clientWidth', () => sizes.wrap);
    size(q('.label-detail__hide-label'), 'offsetWidth', () => sizes.hide);
    size(q('.label-detail__position'), 'offsetWidth', () => sizes.counter);
    size(pill, 'offsetWidth', () => (pill.classList.contains(COMPACT) ? 36 : 80));
    // Everything whose width decides the fit has to be watched, or a change to it goes unnoticed.
    expect(observed).toEqual(expect.arrayContaining(
      ['.label-detail__pano-wrap', '.label-detail__hide-label', '.label-detail__image-adjust',
        '.label-detail__position'].map((sel) => q(sel))));
    return () => {
      callbacks.forEach((cb) => cb());
      return [...pill.classList].filter((name) => name === RIGHT || name === COMPACT);
    };
  }

  test('beside Hide Label while the row fits, and on the right only for as long as the counter is in its way',
    async () => {
      const sizes = { wrap: 390, hide: 100, counter: 0 };
      const refit = await mountSized(sizes);
      expect(refit()).toEqual([]);
      sizes.counter = 60; // 10 + 100 + 6 + 80 + 6 = 202, and the counter starts at 165.
      expect(refit()).toEqual([RIGHT]);
      sizes.counter = 0;
      expect(refit()).toEqual([]);
    });

  test('a wider imagery takes the counter and the pill on the left', async () => {
    const refit = await mountSized({ wrap: 720, hide: 100, counter: 60 });
    expect(refit()).toEqual([]);
  });

  test('keeps its gap from the counter, to the pixel', async () => {
    const sizes = { wrap: 464, hide: 100, counter: 60 }; // The counter starts at 202, where the row and its gap end.
    const refit = await mountSized(sizes);
    expect(refit()).toEqual([]);
    sizes.wrap = 462;
    expect(refit()).toEqual([RIGHT]);
  });

  test('is left alone while it is hidden and has no width to place', async () => {
    const refit = await mountSized({ wrap: 390, hide: 0, counter: 380 });
    Object.defineProperty(mounted.pill, 'offsetWidth', { configurable: true, value: 0 });
    expect(refit()).toEqual([]);
  });

  test('longer Hide Label wording moves it to the right', async () => {
    const sizes = { wrap: 650, hide: 100, counter: 60 };
    const refit = await mountSized(sizes);
    expect(refit()).toEqual([]);
    sizes.hide = 210; // 10 + 210 + 6 + 80 + 6 = 312, and the counter starts at 295.
    expect(refit()).toEqual([RIGHT]);
  });

  test('gives up its word where even the right-hand side is too tight, and stays that way until there is room',
    async () => {
      const sizes = { wrap: 290, hide: 210, counter: 0 };
      const refit = await mountSized(sizes);
      expect(refit()).toEqual([RIGHT, COMPACT]);
      expect(refit()).toEqual([RIGHT, COMPACT]);
      sizes.wrap = 340;
      expect(refit()).toEqual([]);
    });

  test('gives up its word to clear the counter too', async () => {
    const refit = await mountSized({ wrap: 280, hide: 60, counter: 100 }); // Free from 190 to 270.
    expect(refit()).toEqual([RIGHT, COMPACT]);
  });
});
