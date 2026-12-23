/**
 * The AccessScore panel's frame (#6152): the `<aside id="acs-panel">` beside the map, without anything a street or a
 * neighborhood puts in it. It shows and hides the panel, owns the map's right padding and the two CSS variables that
 * publish the panel's width, follows the narrow-window rule, and handles the close button, Escape, where focus goes,
 * and the `Panel` and `PanelClose` logs. The panel never closes on the Escape that a showing psTooltip card takes.
 *
 * What fills it is a view: the street panel or the neighborhood panel. The shell holds one view at a time.
 * A view claims the shell before it renders, which releases the view it replaces without closing in between, so a
 * change of view neither flickers nor logs a second open. A view may implement:
 * - `release()`: drop its state; called when another view claims the shell or the shell closes.
 * - `onEscape()`: return true if it handled Escape itself (the street panel's crossing card closes first).
 *
 * Composition rather than a base class: there is one DOM root and one owner of the map's right edge, and two
 * subclasses on it would bind Escape, the close button and the resize observer twice.
 *
 * @example
 * const shell = new AccessScorePanelShell(document.getElementById('acs-panel'), { map, onClose: deselect, log });
 * shell.claim(view);        // releases the previous view, if another
 * shell.els.title.textContent = 'Main St';
 * shell.show({ reveal: lngLat });
 */

import i18next from 'i18next';
import { tooltipShowing } from '../common/tooltipShowing.js';
import { util } from '../common/utilities.js';
import { setPaddingEdges } from '../ps-map/mapPadding.js';

/**
 * What a view may implement; every member is optional.
 * @typedef {object} AccessScorePanelView
 * @property {() => void} [release] - Drops the view's state when the shell closes or another view claims it.
 * @property {() => boolean} [onEscape] - Handles Escape inside the view; true if handled, so the panel stays.
 */

export class AccessScorePanelShell {
  /**
   * The window width under which the panel covers the map to the right of the controls drawer and takes no map
   * padding, the drawer's rule: narrower, the drawer, the panel and a map worth looking at don't fit side by side.
   * Matches the stylesheet's breakpoint for the panel (`--breakpoint-md`).
   */
  static NARROW_QUERY = '(width <= 992px)';

  #root;
  #map;
  #onClose;
  #log;
  #narrowMq;
  #paddingRight = 0;
  /** @type {?AccessScorePanelView} */
  #view = null;
  #focusFallbacks;
  /** What held focus when the panel opened from closed, where focus goes back to on close. @type {?HTMLElement} */
  #opener = null;

  /**
   * @param {HTMLElement} root - The `<aside id="acs-panel">` the page ships, hidden.
   * @param {object} options - The map and the host's callbacks.
   * @param {maplibregl.Map} options.map - The map, for its padding and for focus on close.
   * @param {(reason: string) => void} options.onClose - Called when the reader closes the panel, with 'button' or
   *   'escape'; the host deselects, which comes back as `close()`.
   * @param {(kind: string, value?: string|number) => void} [options.log] - Called for an interaction worth logging.
   * @param {() => Array<?Element>} [options.focusFallbacks] - Where focus goes on close when the element that
   *   opened the panel is gone or hidden, in order of preference (the selection's ranked row, the dock's toggle).
   *   Read at close time, since the rows are rebuilt as the selection changes; the map is always the last resort.
   */
  constructor(root, { map, onClose, log = () => {}, focusFallbacks = () => [] }) {
    this.#root = root;
    this.#map = map;
    this.#onClose = onClose;
    this.#log = log;
    this.#focusFallbacks = focusFallbacks;
    this.#narrowMq = window.matchMedia
      ? window.matchMedia(AccessScorePanelShell.NARROW_QUERY)
      : { matches: false };
    /**
     * The fixed parts of the panel a view fills. `eyebrow` names what kind of thing the title is, where that is not
     * obvious ("Neighborhood"); `status` is a polite live region for a change made without moving focus.
     */
    this.els = Object.freeze({
      eyebrow: root.querySelector('#acs-panel-eyebrow'),
      status: root.querySelector('#acs-panel-status'),
      title: root.querySelector('#acs-panel-title'),
      meta: root.querySelector('#acs-panel-meta'),
      actions: root.querySelector('#acs-panel-actions'),
      body: root.querySelector('#acs-panel-body'),
    });
    root.querySelector('#acs-panel-close').addEventListener('click', () => this.#requestClose('button'));
    root.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      // The view's own card goes even with a psTooltip card showing: a crossing's dot opens both at once, and one
      // press should take down both.
      if (this.#view?.onEscape?.()) return;
      // psTooltip closes a showing card on this press, so the panel stays. The check is page-wide, since the card
      // is one element for the whole page: any card showing takes the first Escape, the panel the next one.
      if (tooltipShowing()) return;
      this.#requestClose('escape');
    });
    this.#narrowMq.addEventListener?.('change', () => this.applyPadding());
    // The panel is a fraction of the window below about 1190px, so its width follows the window; what is laid out
    // against it (the dock, the map's controls and padding) has to follow too.
    if (typeof ResizeObserver === 'function') new ResizeObserver(() => this.applyPadding()).observe(root);
    this.#setShown(false);
  }

  /** @returns {HTMLElement} The panel's root, for a view's queries over its own markup. */
  get root() {
    return this.#root;
  }

  /** @returns {boolean} Whether the panel is on screen. */
  get open() {
    return !this.#root.hidden;
  }

  /** @returns {?AccessScorePanelView} The view the panel holds, or null. */
  get view() {
    return this.#view;
  }

  /**
   * Makes `view` the panel's view, releasing the one it replaces. Call before rendering into `els`; the panel's
   * visibility does not change.
   * @param {AccessScorePanelView} view - The view about to render.
   */
  claim(view) {
    if (this.#view === view) return;
    const previous = this.#view;
    this.#view = view;
    previous?.release?.();
    this.#resetHead();
  }

  /** Puts the head's optional parts back as a view that uses none of them expects: no eyebrow, no status, no kind. */
  #resetHead() {
    if (this.els.eyebrow) {
      this.els.eyebrow.textContent = '';
      this.els.eyebrow.hidden = true;
    }
    if (this.els.status) this.els.status.textContent = '';
    delete this.#root.dataset.acsKind;
  }

  /**
   * Shows the panel for the view that claimed it: pads the map, moves focus to the title and logs the open, unless a
   * link carried the selection in. Logs only from closed, so a change of view is not a second open.
   * @param {{reveal?: ?{lng: number, lat: number}, fromUrl?: boolean, focus?: boolean}} [options] - `reveal` a point
   *   to keep in view; `fromUrl` for a selection a link carried in; `focus` false to leave focus where it is, for a
   *   change made from a control inside the panel that the view puts focus back on (the rank step buttons).
   */
  show({ reveal = null, fromUrl = false, focus = true } = {}) {
    const wasOpen = this.open;
    if (!wasOpen) {
      const active = document.activeElement;
      // A link's selection was opened by nothing, and a change of view keeps the first opener: that is where the
      // reader came from.
      this.#opener = !fromUrl && active instanceof HTMLElement && active !== document.body
        && !this.#root.contains(active)
        ? active
        : null;
    }
    this.#setShown(true);
    this.applyPadding(reveal);
    if (fromUrl) return;
    if (focus || !wasOpen) this.els.title.focus();
    if (!wasOpen) this.#log('Panel', 'open');
  }

  /**
   * Closes the panel, if open: releases the view, empties the body and the actions, gives back the map's right edge,
   * and, if focus was inside the panel, returns it to the first of: the element that opened the panel, the host's
   * fallbacks, the map. The host calls this from its deselect; a reader's close goes through `onClose`.
   */
  close() {
    if (this.#root.hidden) return;
    const hadFocus = this.#root.contains(document.activeElement);
    this.#setShown(false);
    const view = this.#view;
    this.#view = null;
    view?.release?.();
    this.els.body.innerHTML = '';
    if (this.els.actions) this.els.actions.innerHTML = '';
    this.#resetHead();
    this.applyPadding();
    const opener = this.#opener;
    this.#opener = null;
    // Focus went into the panel on open; it must not vanish into the document when the panel does.
    if (!hadFocus) return;
    for (const el of [opener, ...this.#focusFallbacks(), this.#map.getCanvas?.()]) {
      if (AccessScorePanelShell.#focusable(el)) {
        el.focus();
        if (document.activeElement === el) return;
      }
    }
  }

  /**
   * Whether focus can land on an element: still on the page, not inside anything hidden or inert, and rendered.
   * @param {?Element} el - A candidate.
   * @returns {boolean}
   */
  static #focusable(el) {
    if (!(el instanceof HTMLElement) || !el.isConnected || el.closest('[hidden], [inert]')) return false;
    // A browser without `checkVisibility` (and jsdom, which lays nothing out) gets the checks above alone.
    return typeof el.checkVisibility === 'function' ? el.checkVisibility() : true;
  }

  /**
   * Owns the map's right edge: pads it by the panel's width while open (not when the panel covers a narrow window,
   * where padding that wide would project the center off the canvas), publishes the width for the stylesheet and
   * how much of the map's right edge it covers as `--map-inset-right` (what centers the status pill on the part of
   * the map still visible, with the drawer's `--map-inset-left`), and brings `reveal` into that part when the panel
   * would cover it.
   * @param {?{lng: number, lat: number}} [reveal] - A point to keep in view, if any.
   */
  applyPadding(reveal = null) {
    const open = !this.#root.hidden;
    const width = open ? this.#root.offsetWidth : 0;
    const right = open && !this.#narrowMq.matches ? width : 0;
    const style = this.#root.parentElement?.style;
    style?.setProperty('--acs-panel-width', `${width}px`);
    style?.setProperty('--map-inset-right', `${right}px`);
    let center = null;
    if (reveal && right > 0 && typeof this.#map.project === 'function') {
      const p = this.#map.project(reveal);
      const visibleRight = this.#map.getContainer().clientWidth - right;
      if (p.x > visibleRight) center = reveal;
    }
    if (right === this.#paddingRight && !center) return;
    this.#paddingRight = right;
    setPaddingEdges(this.#map, { right }, { camera: center ? { center } : {} });
  }

  /**
   * The panel's "i" button, `views/common/term`'s markup as the Label Map's `measureInfo` draws it. Its name is a
   * short "More information", so a screen reader hears what it is before anything long. The explanation is its
   * psTooltip card, shown on hover and focus and pinned by a click, a tap, Enter or Space, which is how touch and
   * browse-mode screen-reader users reach it. While the card shows, psTooltip makes it the button's description.
   * A `role="button"` span, not a `<button>`: a native button's own click action would fight the pin.
   *
   * Every "i" has the same name for now; a name per topic is #6232.
   * @param {string} text - The explanation, as plain text.
   * @returns {string} The button's markup.
   */
  static infoHtml(text) {
    const name = util.escapeHTML(i18next.t('common:more-information'));
    return `<span class="acs-info info-button" role="button" tabindex="0" aria-haspopup="dialog" aria-expanded="false"
      aria-label="${name}" data-ps-tooltip="${util.escapeHTML(text)}" data-ps-tooltip-pinnable>
      <span aria-hidden="true">i</span></span>`;
  }

  #setShown(shown) {
    this.#root.hidden = !shown;
    this.#root.inert = !shown;
    this.#root.setAttribute('aria-hidden', String(!shown));
  }

  /** A reader's own close: logged, then handed to the host, whose deselect comes back as `close()`. */
  #requestClose(reason) {
    if (this.#root.hidden) return;
    this.#log('PanelClose', reason);
    this.#onClose(reason);
  }
}
