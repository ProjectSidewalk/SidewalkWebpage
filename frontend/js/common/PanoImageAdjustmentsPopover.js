/**
 * The Image adjustments panel: a pill button that opens a popover of sliders bound to a {@link PanoImageAdjustments}
 * model (#3136), on Explore, desktop Validate (#5501) and the label card (#6248).
 *
 * The markup lives in app/views/common/panoImageAdjustments.scala.html (id="pano-image-adjustments") so its text
 * goes through i18n; this class only wires it. Slider ranges come from the model's SPECS rather than the markup, so
 * there is one place that knows what "100" means. The popover uses the native Popover API like PanoInfoPopover,
 * positioned by JS beside the button, and falls back to the `hidden` attribute where the API is missing. Where it
 * opens is the page's call (`hooks.placement`): below the pill when other pills continue the row to its right, to the
 * right when the pills form a column, as in Explore's full screen. A page can name an element to keep clear instead
 * (`hooks.anchor`): on the label card, a panel beside the pill would cover most of the imagery being adjusted.
 *
 * Page-specific concerns — what to log, and keeping the page's keyboard shortcuts off the sliders so Arrow keys
 * nudge a slider instead of panning the pano — are injected as callbacks, which keeps the class mountable on any
 * page with a pano. A page whose shortcut handler can scope the panel itself needs no keyboard hooks at all.
 *
 * Usage (Explore holds its keyboard lock while the panel is open):
 *   new PanoImageAdjustmentsPopover(imageAdjustments, button, popoverEl, {
 *     placement: () => (immersiveMode.isActive() ? 'right' : 'below'),
 *     onOpen: () => keyboardLock.hold('image-adjustments'),
 *     onClose: (via) => keyboardLock.release('image-adjustments'),
 *     onChange: (values) => tracker.push('ImageAdjustments_Change', values),
 *   });
 *
 * Usage (Validate's KeyboardManager treats the panel as its own scope, so only logging is injected):
 *   new PanoImageAdjustmentsPopover(imageAdjustments, button, popoverEl, {
 *     placement: 'below',
 *     onOpen: () => tracker.push('Click_ImageAdjustments_Open'),
 *   });
 */

import i18next from 'i18next';
import { PanoImageAdjustments } from './PanoImageAdjustments.js';
import { util } from './utilities.js';
import '../../css/components/pano-image-adjustments.css';

export class PanoImageAdjustmentsPopover {
  /** Class on the trigger while any control is off its default, so a persisted setting isn't a mystery later. */
  static ACTIVE_CLASS = 'pano-overlay-button--active';

  /** @type {PanoImageAdjustments} */
  #model;

  /** @type {HTMLElement} */
  #button;

  /** @type {HTMLElement} */
  #popover;

  /** @type {Record<string, HTMLInputElement>} Slider per control name. */
  #sliders = {};

  /** @type {Record<string, HTMLElement>} Live value readout per control name. */
  #outputs = {};

  /** @type {HTMLButtonElement|null} */
  #resetButton;

  /**
   * Visually hidden text inside the trigger that says a filter is in force. The active dot is a pseudo-element, which
   * assistive tech never announces, so without this a screen reader user has no way to learn the imagery is altered.
   * @type {HTMLSpanElement}
   */
  #activeText;

  /**
   * @type {{onOpen: Function, onClose: Function, onChange: Function, onReset: Function,
   *   placement: 'right'|'below'|(() => 'right'|'below'), anchor: ?HTMLElement}}
   */
  #hooks;

  /**
   * True between the Escape keydown that closed the panel and its keyup. The page re-enables its shortcuts on close,
   * and Explore's Escape shortcut fires on keyup, so without swallowing that keyup the same keypress that closed the
   * panel would also drop the labeler out of labeling mode.
   * @type {boolean}
   */
  #swallowEscapeKeyup = false;

  /**
   * @param {PanoImageAdjustments} model
   * @param {HTMLElement} button - The trigger. Gets `aria-expanded`, `aria-controls` and the active-dot class.
   * @param {HTMLElement} popover - The `#pano-image-adjustments` element from the Twirl partial.
   * @param {object} [hooks]
   * @param {() => void} [hooks.onOpen] - Called when the panel opens (log it; suspend page shortcuts).
   * @param {(via: string) => void} [hooks.onClose] - Called when the panel closes by any path, with how: 'toggle'
   *     (the pill), 'close' (the X), 'escape', 'outside' (a click elsewhere), 'focusout' (Tab left the panel), or
   *     whatever a page passes close().
   * @param {(values: Record<string, number>) => void} [hooks.onChange] - Called once per committed slider change
   *     (the `change` event, i.e. on release), with the resulting values. Not called per pixel of drag.
   * @param {() => void} [hooks.onReset] - Called when the Reset button is used.
   * @param {'right'|'below'|(() => 'right'|'below')} [hooks.placement] - Which side of the trigger the panel opens
   *     on, or a function asked on every open and resize for a page whose layout changes (Explore's full screen).
   *     Defaults to 'right'. Either side falls back to the other when the viewport has no room for it.
   * @param {HTMLElement} [hooks.anchor] - An element to place the panel around in place of the trigger, so the panel
   *     doesn't cover it: under it, else to its right, else to its left. `placement` is not used then.
   */
  constructor(model, button, popover, hooks = {}) {
    this.#model = model;
    this.#button = button;
    this.#popover = popover;
    this.#hooks = {
      onOpen: hooks.onOpen || (() => {}),
      onClose: hooks.onClose || (() => {}),
      onChange: hooks.onChange || (() => {}),
      onReset: hooks.onReset || (() => {}),
      placement: hooks.placement || 'right',
      anchor: hooks.anchor || null,
    };

    if (!this.#button || !this.#popover) {
      console.error('PanoImageAdjustmentsPopover: trigger or #pano-image-adjustments missing. '
        + 'Include @common.panoImageAdjustments() in the view.');
      return;
    }

    this.#button.setAttribute('aria-expanded', 'false');
    this.#button.setAttribute('aria-controls', this.#popover.id);
    this.#button.setAttribute('aria-haspopup', 'dialog');
    this.#activeText = this.#button.querySelector('.pano-image-adjustments-active-text');
    if (!this.#activeText) {
      this.#activeText = document.createElement('span');
      this.#activeText.className = 'sr-only pano-image-adjustments-active-text';
      this.#activeText.hidden = true;
      this.#button.appendChild(this.#activeText);
    }
    // Without the Popover API the panel is an ordinary off-screen element, which Tab and screen readers would still
    // reach; `hidden` keeps it out of both until opened.
    if (typeof this.#popover.showPopover !== 'function') this.#popover.setAttribute('hidden', '');

    this.#wireSliders();
    this.#resetButton = this.#popover.querySelector('[data-action="reset"]');
    this.#resetButton?.addEventListener('click', () => {
      this.#model.reset();
      this.#hooks.onReset();
      this.#sliders[PanoImageAdjustments.KEYS[0]]?.focus();
    });

    this.#popover.querySelector('[data-action="close"]')?.addEventListener('click', () => this.close('close'));
    this.#button.addEventListener('click', () => (this.isOpen() ? this.close('toggle') : this.open()));

    // Light dismiss: a click anywhere outside the panel and its trigger closes it. Clicking the pano to pan counts.
    document.addEventListener('click', (e) => {
      const target = /** @type {Node} */ (e.target);
      if (this.isOpen() && !this.#popover.contains(target) && !this.#button.contains(target)) this.close('outside');
    });
    // Tabbing out of the panel closes it too, so the page's shortcuts don't stay suspended behind an open panel
    // the keyboard user has moved on from. The trigger listens as well: with the trigger as the popover's source,
    // Shift+Tab from the first slider lands on the trigger, and the next Shift+Tab leaves from there.
    this.#popover.addEventListener('focusout', this.#closeIfFocusLeft);
    this.#button.addEventListener('focusout', this.#closeIfFocusLeft);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this.isOpen()) {
        e.stopPropagation();
        // Stopping the event isn't enough for a <dialog> host, which closes as the key's default action.
        e.preventDefault();
        this.#swallowEscapeKeyup = true;
        this.close('escape');
      }
    }, { capture: true });
    window.addEventListener('keyup', (e) => {
      if (this.#swallowEscapeKeyup && e.key === 'Escape') {
        e.stopPropagation();
        this.#swallowEscapeKeyup = false;
      }
    }, { capture: true });
    // The panel is anchored to the pill, and the pill moves when the tool rescales with the window.
    const reposition = () => {
      if (this.isOpen()) this.#position();
    };
    window.addEventListener('resize', reposition);
    // Capture: a scrolling container (the label card's dialog) moves the anchor without a window scroll.
    if (this.#hooks.anchor) window.addEventListener('scroll', reposition, { capture: true });

    this.#model.onChange(() => this.#render());
    this.#render();
  }

  /**
   * Optional-chained because KeyboardManager asks on every keydown, and a page missing the trigger still constructs
   * this object (the constructor logs and returns early); throwing there would kill every shortcut.
   * @returns {boolean}
   */
  isOpen() {
    return this.#button?.getAttribute('aria-expanded') === 'true';
  }

  /** Opens the panel on the side of the trigger the placement hook names and moves focus to the first slider. */
  open() {
    if (this.isOpen()) return;
    this.#button.setAttribute('aria-expanded', 'true');
    if (typeof this.#popover.showPopover === 'function') {
      // Naming the trigger as the source puts the popover right after it in sequential focus order, so Tab or
      // Shift+Tab out of the panel lands beside the pill instead of wherever the partial sits in the page. Browsers
      // that predate the options dictionary ignore it.
      this.#popover.showPopover({ source: this.#button });
    } else {
      this.#popover.removeAttribute('hidden');
    }
    this.#position();
    this.#hooks.onOpen();
    this.#sliders[PanoImageAdjustments.KEYS[0]]?.focus();
  }

  /**
   * Closes the panel, returning focus to the trigger if it was inside.
   * @param {string} [via] - How it closed, passed to the onClose hook; see the constructor.
   */
  close(via = 'toggle') {
    if (!this.isOpen()) return;
    const hadFocus = this.#popover.contains(document.activeElement);
    // Flip the state before hiding: hiding moves focus, and the focusout handler must see the panel as closed.
    this.#button.setAttribute('aria-expanded', 'false');
    if (typeof this.#popover.hidePopover === 'function') {
      this.#popover.hidePopover();
    } else {
      this.#popover.setAttribute('hidden', '');
    }
    this.#hooks.onClose(via);
    if (hadFocus) this.#button.focus();
  }

  /**
   * Closes the panel when focus moves somewhere outside both it and its trigger. A null `relatedTarget` (focus going
   * to the body, or the window losing focus) is ignored, so switching tabs doesn't dismiss the panel.
   * @param {FocusEvent} e
   */
  #closeIfFocusLeft = (e) => {
    const next = /** @type {Node|null} */ (e.relatedTarget);
    if (this.isOpen() && next && !this.#popover.contains(next) && !this.#button.contains(next)) {
      this.close('focusout');
    }
  };

  /** Binds each `[data-adjust]` slider to its control: range from SPECS, `input` applies, `change` logs. */
  #wireSliders() {
    for (const key of PanoImageAdjustments.KEYS) {
      const slider = /** @type {HTMLInputElement|null} */ (this.#popover.querySelector(`[data-adjust="${key}"]`));
      if (!slider) continue;
      const spec = PanoImageAdjustments.SPECS[key];
      slider.min = String(spec.min);
      slider.max = String(spec.max);
      slider.step = String(spec.step);
      this.#sliders[key] = slider;
      this.#outputs[key] = this.#popover.querySelector(`[data-adjust-value="${key}"]`);

      slider.addEventListener('input', () => this.#model.set(key, Number(slider.value)));
      slider.addEventListener('change', () => this.#hooks.onChange(this.#model.values()));
    }
  }

  /** Reflects the model into the sliders, readouts, Reset button and the trigger's active dot. */
  #render() {
    const atDefault = this.#model.isDefault();
    for (const key of PanoImageAdjustments.KEYS) {
      const value = this.#model.get(key);
      const slider = this.#sliders[key];
      if (slider && Number(slider.value) !== value) slider.value = String(value);
      const readout = PanoImageAdjustmentsPopover.formatValue(key, value);
      if (slider) slider.setAttribute('aria-valuetext', readout);
      if (this.#outputs[key]) this.#outputs[key].textContent = readout;
    }
    if (this.#resetButton) this.#resetButton.disabled = atDefault;
    this.#button.classList.toggle(PanoImageAdjustmentsPopover.ACTIVE_CLASS, !atDefault);
    // Read at render time rather than once at construction, so the text follows i18next however late it is ready.
    // The leading space keeps the pill's accessible name from running "Image" and this text together.
    if (!atDefault) {
      this.#activeText.textContent = ` ${i18next.t('common:image-adjustments.active-sr')}`;
    }
    this.#activeText.hidden = atDefault;
  }

  /**
   * The readout beside a slider: shadows as a signed strength, the percentage controls as percentages.
   * @param {string} key
   * @param {number} value
   * @returns {string}
   */
  static formatValue(key, value) {
    if (key === 'shadows') return value > 0 ? `+${value}` : '0';
    return `${value}%`;
  }

  /**
   * Places the panel on the side of the trigger the placement hook names, keeping it off the pills that continue the
   * trigger's row or column, or around the anchor hook's element when there is one. The first side with room wins;
   * when none has any, the result is clamped to the viewport.
   */
  #position() {
    const uiScale = util.uiScale();
    const gap = 6 * uiScale;
    const margin = 8;
    const { anchor, placement } = this.#hooks;
    const box = (anchor ?? this.#button).getBoundingClientRect();
    const pop = this.#popover.getBoundingClientRect();
    const right = { left: box.right + gap, top: box.top };
    const below = { left: box.left, top: box.bottom + gap };
    const leftOf = { left: box.left - gap - pop.width, top: box.top };
    const fitsRight = right.left + pop.width <= window.innerWidth - margin;
    const fitsBelow = below.top + pop.height <= window.innerHeight - margin;
    let spot;
    if (anchor) {
      if (fitsBelow) spot = below;
      else if (fitsRight) spot = right;
      else spot = leftOf.left >= margin ? leftOf : below;
    } else {
      const side = typeof placement === 'function' ? placement() : placement;
      if (side === 'below') spot = fitsBelow ? below : right;
      else spot = fitsRight ? right : below;
    }
    const left = Math.max(margin, Math.min(spot.left, window.innerWidth - pop.width - margin));
    const top = Math.max(margin, Math.min(spot.top, window.innerHeight - pop.height - margin));
    this.#popover.style.left = `${Math.round(left)}px`;
    this.#popover.style.top = `${Math.round(top)}px`;
  }
}
