/**
 * A generic, reusable toast notification. Renders a small card with an optional icon, a title, a message, an optional
 * action button, and a close (X) button. It lives on <body> (fixed-positioned) and floats over a reference element.
 *
 * Dismiss behavior: the toast starts slightly transparent and fades itself out after `duration` ms. Hovering or
 * focusing it makes it fully opaque; focus also pauses the auto-dismiss timer, and so does hover on a toast that
 * carries an action button. Clicking the close button (or calling dismiss()) fades it out immediately.
 *
 * Queueing: toasts sharing an anchor are positioned identically, so they show one at a time -- Explore alone raises
 * six over `#pano`, and overlapping them leaves two `role="status"` regions live at once. A toast with an action
 * button pauses its timer on hover, so an incumbent under the cursor holds the queue indefinitely; a caller whose
 * message can go stale should re-check it still applies when its turn comes.
 *
 * Holding: a toast sits above every dialog on the page, so one raised while a dialog covers its anchor would draw on
 * top of the dialog. A page holds the anchor for as long as the dialog is up (`Toast.hold`): the toast on screen
 * waits at the front of the queue, and nothing shows until `Toast.release`.
 *
 * Specialized toasts (e.g. badge-unlock celebrations) should extend or compose this class rather than re-implement it.
 */

import i18next from 'i18next';
import { util } from './utilities.js';
import { newTabNote } from './newTabNote.js';
import '../../css/components/toast.css';

export class Toast {
  // Fade-out transition duration (ms). Kept in sync with the CSS opacity transition on `.ps-toast`. Public so a
  // caller sequencing work after a toast doesn't re-encode it as a magic number.
  static FADE_MS = 500;

  // Anchor -> the toast on screen for it, and those waiting. Entries are dropped once an anchor goes idle, so a
  // detached element is never retained here.
  static #ANCHORLESS = Symbol('anchorless');
  static #live = new Map();
  static #waiting = new Map();
  static #held = new Set();

  #el;
  #reference;
  #top;
  #duration;
  #timerId = null;
  #dismissed = false;
  #repositionHandler = null;
  #resizeObserver = null;
  #pauseOnHover;
  #onClose;
  #onShow;
  #shown = false;
  #hovered = false;
  #focused = false;
  #queued = false;

  /**
   * @param {object} opts
   * @param {string} [opts.title] - Bold heading line.
   * @param {string} [opts.message] - Secondary message line.
   * @param {string} [opts.messageHtml] - The message as markup, for a translation that carries its own (a `<kbd>` key
   *     name), instead of `message`. Sanitized; escape any outside values interpolated into it.
   * @param {string} [opts.icon] - Decorative image URL shown to the left of the text, which already says what it is.
   * @param {{label: string, href?: string, onClick?: (e: MouseEvent) => void, secondary?: boolean}}
   *     [opts.button] - An optional action button: a link with `href`, or a callback with `onClick`. `secondary` for
   *     one that lets the reader opt out ("Don't show again") rather than act on the message.
   * @param {HTMLElement} [opts.reference] - Element the toast floats over (defaults to the viewport).
   * @param {number} [opts.top] - Distance in px from the top of the reference to the toast's top edge. Without
   *      it the toast sits 10% of the way down, which suits a passing note over a pano; a standing instruction over
   *      a map wants the edge, in line with the page's other floating controls.
   * @param {number} [opts.duration] - Milliseconds before auto-dismiss (defaults to 5000).
   * @param {boolean} [opts.dark] - Dark surface instead of white — for toasts that float over photography, where a
   *      white card glares against the imagery and reads as part of the UI chrome rather than a passing note.
   * @param {boolean} [opts.compact] - Tighter padding and smaller type, for a one-line aside rather than an
   *      announcement with a title and an action.
   * @param {() => void} [opts.onClose] - Called when the user clicks the close button, and not when the toast fades
   *      out on its own: the two say different things about whether the message was read.
   * @param {() => void} [opts.onShow] - Called once, when the toast first appears, which a queue or a hold can put
   *      off for a while, or forever if the page is left first.
   */
  constructor(opts) {
    this.#reference = opts.reference || null;
    this.#top = opts.top ?? null;
    this.#duration = opts.duration ?? 5000;
    this.#onClose = opts.onClose || null;
    this.#onShow = opts.onShow || null;
    // A toast anchored to a small control (a failed dashboard rename) opens under the cursor that just clicked it,
    // so pausing on hover would strand it on screen until the user happened to move the mouse. Only a toast with an
    // action button to reach for earns the pause.
    this.#pauseOnHover = Boolean(opts.button);
    this.#el = this.#build(opts);
  }

  /**
   * Convenience factory: builds a toast, shows it, and returns the instance.
   * @param {object} opts - See the constructor.
   * @returns {Toast}
   */
  static show(opts) {
    const toast = new Toast(opts);
    toast.show();
    return toast;
  }

  /** Builds the toast DOM subtree (but does not attach it to the page). */
  #build(opts) {
    const el = document.createElement('div');
    el.className = ['ps-toast', opts.dark && 'ps-toast--dark', opts.compact && 'ps-toast--compact']
      .filter(Boolean).join(' ');
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    // Names what the toast floats over, so a page can style its own anchors' toasts and leave others alone
    // (Explore makes pano toasts click-through while labeling, #5496).
    if (opts.reference?.id) el.dataset.anchor = opts.reference.id;

    if (opts.icon) {
      const icon = document.createElement('img');
      icon.className = 'ps-toast__icon';
      icon.src = opts.icon;
      icon.alt = '';
      el.appendChild(icon);
    }

    const text = document.createElement('div');
    text.className = 'ps-toast__text';
    if (opts.title) {
      const title = document.createElement('div');
      title.className = 'ps-toast__title';
      title.textContent = opts.title;
      text.appendChild(title);
    }
    if (opts.message || opts.messageHtml) {
      const message = document.createElement('div');
      message.className = 'ps-toast__message';
      if (opts.messageHtml) message.replaceChildren(util.sanitizeHtml(opts.messageHtml));
      else message.textContent = opts.message;
      text.appendChild(message);
    }
    el.appendChild(text);

    if (opts.button) el.appendChild(this.#buildButton(opts.button));

    // Close button.
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'ps-toast__close';
    close.setAttribute('aria-label', i18next.t('common:close'));
    const closeIcon = document.createElement('img');
    closeIcon.className = 'ps-toast__close-icon';
    closeIcon.src = util.assetPath('images/icons/cross.svg');
    closeIcon.alt = '';
    close.appendChild(closeIcon);
    close.addEventListener('click', () => {
      if (this.#onClose) this.#onClose();
      this.dismiss();
    });
    el.appendChild(close);

    el.addEventListener('mouseenter', () => {
      this.#hovered = true;
      this.#applyHoverFocusState();
    });
    el.addEventListener('mouseleave', () => {
      this.#hovered = false;
      this.#applyHoverFocusState();
    });

    // Focus always pauses the timer, or a toast fades out from under someone tabbing toward its action button — and
    // the role="status" announcement gives no cue that it is on a clock (WCAG 2.2.1). These bubble from the buttons.
    el.addEventListener('focusin', () => {
      this.#focused = true;
      this.#applyHoverFocusState();
    });
    el.addEventListener('focusout', () => {
      this.#focused = false;
      this.#applyHoverFocusState();
    });

    return el;
  }

  /**
   * Builds the action button using the shared design-system button classes.
   * @param {{label: string, href?: string, onClick?: (e: MouseEvent) => void, secondary?: boolean}}
   *     button - A link-style action with `href`, or a callback with `onClick`.
   * @returns {HTMLElement}
   */
  #buildButton(button) {
    let el;
    if (button.href) {
      el = document.createElement('a');
      el.href = button.href;
      // A toast pops up over work in progress, so its link opens beside the page instead of leaving it.
      el.target = '_blank';
      el.rel = 'noopener noreferrer';
      el.append(button.label, newTabNote());
    } else {
      el = document.createElement('button');
      el.type = 'button';
      el.addEventListener('click', button.onClick);
      el.textContent = button.label;
    }
    const variant = button.secondary ? 'button--secondary' : 'button--primary';
    el.className = `ps-toast__button button ${variant} button--small`;
    return el;
  }

  /**
   * Shows the toast, or queues it behind one already live on the same anchor. Returns immediately either way;
   * dismiss() before its turn simply drops it from the queue.
   */
  show() {
    const anchor = this.#anchorKey();
    const live = Toast.#live.get(anchor);
    if ((live && live !== this) || Toast.#held.has(anchor)) {
      this.#queued = true;
      const waiting = Toast.#waiting.get(anchor) || [];
      waiting.push(this);
      Toast.#waiting.set(anchor, waiting);
      return;
    }
    Toast.#live.set(anchor, this);
    this.#mount();
  }

  /**
   * Keeps toasts off an anchor while something covers it. The toast on screen is taken down and goes first once the
   * anchor is released, with its full time again, since it may have been up only a moment. One fading out is left to
   * finish. Holding twice is one hold: a page with several dialogs tracks them itself.
   * @param {?HTMLElement} reference - The element the toasts float over; null for anchorless toasts.
   */
  static hold(reference) {
    const anchor = reference || Toast.#ANCHORLESS;
    if (Toast.#held.has(anchor)) return;
    Toast.#held.add(anchor);
    const live = Toast.#live.get(anchor);
    if (!live || live.#dismissed) return;
    live.#unmount();
    live.#el.remove();
    Toast.#live.delete(anchor);
    live.#queued = true;
    Toast.#waiting.set(anchor, [live, ...(Toast.#waiting.get(anchor) || [])]);
  }

  /**
   * Lets toasts back onto an anchor, starting with the first in line.
   * @param {?HTMLElement} reference - The element passed to `hold`.
   */
  static release(reference) {
    const anchor = reference || Toast.#ANCHORLESS;
    if (!Toast.#held.delete(anchor)) return;
    if (!Toast.#live.has(anchor)) Toast.#showNext(anchor);
  }

  /**
   * Re-places every live toast against its reference. A toast follows window resizes on its own; a page that moves
   * its reference without one (Explore's immersive toggle re-lays the tool out in place, #5085) calls this instead.
   */
  static repositionAll() {
    for (const toast of Toast.#live.values()) toast.#position();
  }

  /** @returns {Element|symbol} Queue key. Anchorless toasts share one, since they share one position. */
  #anchorKey() {
    return this.#reference || Toast.#ANCHORLESS;
  }

  /**
   * Hands the anchor to the next waiting toast, or releases it. Called once this element is gone, so a successor
   * never overlaps its predecessor's fade.
   */
  #releaseAnchor() {
    const anchor = this.#anchorKey();
    Toast.#live.delete(anchor);
    Toast.#showNext(anchor);
  }

  /**
   * Shows the first toast waiting on a free anchor, unless the anchor is held.
   * @param {Element|symbol} anchor - Queue key.
   */
  static #showNext(anchor) {
    if (Toast.#held.has(anchor)) return;
    const waiting = Toast.#waiting.get(anchor) || [];
    const next = waiting.shift();
    if (waiting.length) Toast.#waiting.set(anchor, waiting);
    else Toast.#waiting.delete(anchor);
    if (next) {
      next.#queued = false;
      Toast.#live.set(anchor, next);
      next.#mount();
    }
  }

  #mount() {
    this.#host().appendChild(this.#el);
    this.#position();

    // The toast is fixed-positioned over the reference, so keep it aligned as the viewport changes — and as the
    // reference itself is re-laid out without one (a panel opening beside a map, a font swapping in). A toast held
    // open for a whole stage of a page (RouteBuilder's instructions) drifts off-center otherwise.
    this.#repositionHandler = () => this.#position();
    window.addEventListener('resize', this.#repositionHandler);
    if (this.#reference && typeof ResizeObserver !== 'undefined') {
      this.#resizeObserver = new ResizeObserver(this.#repositionHandler);
      this.#resizeObserver.observe(this.#reference);
    }

    // Force a reflow so the entry transition runs from the initial (hidden) state.
    void this.#el.offsetWidth;
    this.#el.classList.add('ps-toast--visible');
    this.#startTimer();
    if (!this.#shown) {
      this.#shown = true;
      this.#onShow?.();
    }
  }

  /**
   * Undoes #mount short of removing the element, which dismiss() does only after the fade. The hover and focus a
   * removed element had can't end with an event, so they are cleared here.
   */
  #unmount() {
    this.#clearTimer();
    window.removeEventListener('resize', this.#repositionHandler);
    this.#resizeObserver?.disconnect();
    this.#resizeObserver = null;
    this.#hovered = false;
    this.#focused = false;
    this.#el.classList.remove('ps-toast--visible', 'ps-toast--hover');
  }

  /**
   * The element to mount the toast into. Normally <body>, but if the reference lives inside a modal <dialog> (opened
   * with showModal(), e.g. the LabelMap label-detail popup), that dialog renders in the browser's top layer — above
   * every normal stacking context regardless of z-index. Mounting the toast inside that dialog puts it in the same top
   * layer so it floats above the popup instead of behind it. The dialog has no transform, so the toast's fixed
   * positioning stays viewport-relative either way.
   * @returns {HTMLElement}
   */
  #host() {
    const dialog = this.#reference?.closest('dialog');
    return dialog?.matches(':modal') ? dialog : document.body;
  }

  /**
   * Positions the toast horizontally centered over the reference element. Vertically it sits at the caller's `top`
   * offset, or else 10% down from the top, or at the reference's inline `--toast-min-top` (a px length the page's
   * layout code sets) when that is lower: Explore's immersive mode floats its label-type strip over the top of the
   * pano, and a toast 10% down a full-window pano lands on it.
   *
   * The center is then pulled back inside the viewport if half the toast would hang past either edge. The toast is
   * fixed-positioned, so an overhang is not scrollable — whatever lands outside is simply unreachable — and a
   * reference near the edge of a narrow window (or just a long translation) is enough to put it there.
   */
  #position() {
    const VERTICAL_FRACTION = 0.10;
    const EDGE = 8;
    const rect = this.#reference
      ? this.#reference.getBoundingClientRect()
      : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };

    const halfWidth = this.#el.getBoundingClientRect().width / 2;
    const minCenter = EDGE + halfWidth;
    const maxCenter = window.innerWidth - EDGE - halfWidth;
    // Left-align rather than center when the toast is wider than the viewport, so its start stays readable.
    const center = Math.min(Math.max(rect.left + rect.width / 2, minCenter), Math.max(maxCenter, minCenter));

    this.#el.style.left = `${center}px`;
    const minTop = parseFloat(this.#reference?.style?.getPropertyValue('--toast-min-top')) || 0;
    const offset = this.#top ?? rect.height * VERTICAL_FRACTION;
    this.#el.style.top = `${Math.max(rect.top + offset, minTop)}px`;
  }

  /** Fades the toast out and removes it from the DOM. Safe to call more than once. */
  dismiss() {
    if (this.#dismissed) return;
    this.#dismissed = true;
    this.#clearTimer();
    // Waiting off screen: nothing to fade, and whatever holds the anchor keeps it.
    if (this.#queued) {
      const anchor = this.#anchorKey();
      const waiting = Toast.#waiting.get(anchor).filter((t) => t !== this);
      if (waiting.length) Toast.#waiting.set(anchor, waiting);
      else Toast.#waiting.delete(anchor);
      this.#queued = false;
      return;
    }
    this.#unmount();
    setTimeout(() => {
      this.#el.remove();
      this.#releaseAnchor();
    }, Toast.FADE_MS);
  }

  /**
   * Brightens the toast while it is hovered or focused, and stops or resumes the auto-dismiss countdown to match.
   * A running countdown is left alone rather than restarted, so a cursor passing over a toast that doesn't pause on
   * hover can't keep extending its life.
   */
  #applyHoverFocusState() {
    if (this.#dismissed) return;
    this.#el.classList.toggle('ps-toast--hover', this.#hovered || this.#focused);
    if (this.#focused || (this.#hovered && this.#pauseOnHover)) this.#clearTimer();
    else if (this.#timerId === null) this.#startTimer();
  }

  /** Starts (or restarts) the auto-dismiss countdown. A non-positive duration disables auto-dismiss. */
  #startTimer() {
    this.#clearTimer();
    if (this.#duration > 0) this.#timerId = setTimeout(() => this.dismiss(), this.#duration);
  }

  /** Cancels any pending auto-dismiss countdown. */
  #clearTimer() {
    if (this.#timerId !== null) {
      clearTimeout(this.#timerId);
      this.#timerId = null;
    }
  }
}
