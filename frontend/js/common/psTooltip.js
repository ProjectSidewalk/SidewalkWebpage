/**
 * Shared, design-token-styled tooltip for any element marked with `data-ps-tooltip="text"`.
 *
 * A single fixed-position card (`.ps-tooltip`, styled in main.css) follows the active trigger: it appears near the
 * element after a short hover delay (or immediately on keyboard focus), preferring the space above the trigger and
 * flipping below when there isn't room. Add `data-ps-tooltip-placement="bottom"` to reverse that preference, for a
 * trigger sitting at the bottom of a panel the tooltip must not cover, or `"left"` / `"right"` to put it beside the
 * trigger, for items stacked in a column where a card above or below would sit on the neighbor. A tail points back
 * at the trigger; this file places it, and main.css draws it. Escape dismisses it (WCAG 1.4.13). Set the attribute
 * directly, or via i18nDom's `data-i18n-tooltip="ns:key"` so the text stays translated. `data-ps-tooltip-theme="light"`
 * gives a white card, for content styled for a light ground (Gallery's overflow tag pills). Dispatch a bubbling
 * `ps-tooltip:show` event on a trigger to open its card at once, skipping the hover delay (copyToClipboard does).
 *
 * **The attribute value is plain text**, so outside text goes in as-is. A card needing markup (an image, links) uses
 * `data-ps-tooltip-html`, which wins and goes through `util.sanitizeHtml`: escape outside values into that markup, and
 * escape the whole card again when it is itself written into a markup string.
 * `AcrossCitiesPage.#dayTipHtml` is the worked example, and `test/js/acrossCitiesBreakdowns.test.js` pins it.
 *
 * **Pinning (opt-in).** A trigger that also carries `data-ps-tooltip-pinnable` can be clicked (or given Enter/Space
 * from the keyboard) to pin its card open (#5495). A pinned card stops following the pointer and takes pointer events,
 * so links inside it work; it becomes a non-modal dialog, and pinning from the keyboard moves focus into it so its
 * links are reachable with Tab. Escape, a click outside, focus leaving, or clicking the trigger again unpins it, and
 * Escape hands focus back to the trigger. Give such a trigger `aria-haspopup="dialog"` and it gets `aria-expanded`
 * kept in step. Make the trigger a focusable non-native element (`role="button"` + `tabindex`), never a `<button>` or
 * `<a href>`: those have an Enter/click action of their own, which pinning would fight with. Everything else about the
 * tooltip is unchanged for triggers that don't opt in.
 *
 * **Interactive cards (opt-in, #6125).** A trigger that also carries `data-ps-tooltip-interactive` gets a card a reader
 * can use, not just glance at: the shared label card (`common/label-card/`) is the worked example. Such a card
 * - takes the pointer, and closes only once the pointer has been off both trigger and card for a moment; passing over
 *   another trigger on the way to it doesn't swap it (a swap needs the usual hover delay);
 * - closes on Escape and swallows that key's keyup too, so a tool that acts on Escape at keyup (Explore's context
 *   menu) doesn't also close; the next Escape is the page's again;
 * - is described by its `[data-ps-tooltip-describe]` parts rather than all of it, and Alt+Up from the trigger moves
 *   focus into it, pinned as a dialog named by its `[data-ps-tooltip-title]`, so its links are reachable; Escape or
 *   Tab past its last stop goes back to the trigger;
 * - opens on a touch long-press, pinned, without firing the trigger's own click; a tap on the trigger opens nothing
 *   (its compatibility mouseover and the focus it gives are ignored), and a tap elsewhere closes the card;
 * - closes when its host dispatches `ps-tooltip:hide` on any element containing the trigger (a menu closing, a
 *   button just used), and stays shut until the pointer has left the trigger;
 * - re-places itself when an image in it loads or a `<details>` in it toggles, rather than re-rendering under a
 *   focused link, and reports the toggle as `ps-tooltip:toggle` (`detail.details`, `detail.open`) on its trigger;
 * - fires `ps-tooltip:shown` (`detail.via`: hover, focus, touch, click, keyboard or event) and `ps-tooltip:hidden`
 *   (`detail.via`: leave, blur, escape, outside, removed, scroll, replaced, toggle or closed, plus
 *   `detail.durationMs`) on its trigger, and `ps-tooltip:link` (`detail.link`) when a link in it is clicked or
 *   middle-clicked, for logging.
 * `data-ps-tooltip-dock="<selector>"` with a left/right placement puts the card beside the trigger's closest ancestor
 * matching the selector (a menu panel) instead of beside the trigger, level with the trigger. With a top placement the
 * card goes above that ancestor, in line with the trigger, or below it, or beside it, whichever first has room.
 * `data-ps-tooltip-delay="<ms>"` replaces the hover delay before the trigger's card opens, for a trigger the pointer
 * mostly passes over on its way to a click (Explore's label-type buttons, #6148). Swapping to it from another open card
 * still takes the usual delay, since by then the reader is browsing cards. Triggers without these
 * attributes keep every behavior described above them.
 *
 * Loaded globally from main.scala.html (like i18nDom.js); no per-app setup needed — listeners are delegated on the
 * document, so triggers added at any time just work.
 */

import { util } from './utilities.js';

(() => {
  const SHOW_DELAY_MS = 250;
  // Trigger-to-card gap. The tail is drawn into it, so this has to stay above the tail's height below.
  const TRIGGER_GAP_PX = 8;
  const VIEWPORT_MARGIN_PX = 8;
  // Half the tail's width and the card's corner radius, both matching main.css. Their sum is how far the tail has to
  // stay in from either end of the card for its base to land on a straight run of edge rather than on a corner.
  const TAIL_HALF_WIDTH_PX = 6;
  const CORNER_RADIUS_PX = 6;

  // How long an interactive card waits, once the pointer has left both it and its trigger, before closing: long enough
  // to cross the gap between them, or to wobble off the edge and back.
  const LEAVE_GRACE_MS = 200;
  // How long a finger has to rest on an interactive trigger to open its card rather than tap it.
  const LONG_PRESS_MS = 500;
  // How far a finger may drift during a long-press before it counts as a scroll instead.
  const LONG_PRESS_SLOP_PX = 10;
  // How long after a touch a mouseover is taken for the browser's compatibility event for that touch, not a mouse.
  const TOUCH_MOUSE_COMPAT_MS = 800;

  const TEXT_ATTR = 'data-ps-tooltip';
  const HTML_ATTR = 'data-ps-tooltip-html';
  const INTERACTIVE_ATTR = 'data-ps-tooltip-interactive';
  const TRIGGER_SELECTOR = `[${TEXT_ATTR}], [${HTML_ATTR}]`;
  const VIA_CLASSES = ['hover', 'focus', 'touch', 'click', 'keyboard', 'event'].map((via) => `ps-tooltip--via-${via}`);

  let tooltip = null;
  let activeTrigger = null; // The trigger whose tooltip is visible, or pending via showTimer.
  let showTimer = null;
  let pinned = false; // True while the visible card is pinned open for its links (see the header).
  let refocusing = false; // True while Escape hands focus back to the trigger of the card it closed.
  // Watches the open trigger's text for changes under it. A toggle button relabels itself on click, and the pointer
  // is still resting on it at that moment, so without this the card sits there describing the state just left.
  let textObserver = null;
  // Watches for the open trigger leaving the document (a re-rendered tag row, a card swapped out under the pointer):
  // no mouse event announces that, so the card would sit there until the pointer next crossed an element.
  let removalObserver = null;
  // The card on screen, for the open/close events of an interactive one: its trigger, when it opened, and whether it
  // was interactive then (a host retiring the card may drop the attribute before the close is reported).
  let shown = null;
  let clickedAt = null; // Where the last click in the card was: {x, y}, or null for one made from the keyboard.
  let restingAt = null; // Where a click resized the card under the pointer, until the pointer moves (see `mouseover`).
  let heldSide = null; // Where a card docked above or below its panel opened, kept as it grows (see `place`).
  let leaveTimer = null; // An interactive card's close, pending while the pointer is off both it and its trigger.
  let swapTimer = null; // An interactive card's swap to the trigger the pointer is resting on, pending the hover delay.
  let swapTarget = null; // The trigger that swap is for.
  let suppressed = null; // A trigger whose card its host closed; it stays shut until the pointer leaves the trigger.
  let pressedInCard = false; // Whether the last press was on the open card, which moves focus nowhere; used once.
  let hiding = false; // True while hide() runs, so the blur its unpinning causes can't close the card a second time.
  let focusFromTrigger = false; // Whether focus went into the open card from its trigger, so Escape may return it.
  let lastTouchAt = -Infinity; // When the last touch began or ended, to tell its compatibility mouseover.
  let swallowEscapeKeyup = false; // True between the Escape keydown that closed an interactive card and its keyup.
  let longPress = null; // A touch resting on an interactive trigger: {trigger, x, y, timer}.
  let longPressed = null; // The trigger a long-press just opened, until the next pointerdown.
  let swallowClick = false; // True until the click that ends a long-press has been kept from the trigger.

  /**
   * Reads the zoom factor `util.applyToolScale` puts on the document root, so the gaps measured here match the tail
   * and corner radius that main.css scales by the same value. Pages outside the Explore/Validate tools never set it.
   * @returns {number} The current --ui-scale, or 1 where it is unset or unusable.
   */
  const uiScale = () => {
    const raw = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ui-scale'));
    return Number.isFinite(raw) && raw > 0 ? raw : 1;
  };

  /**
   * @param {MouseEvent} event
   * @returns {boolean} Whether the pointer is still where it was when a disclosure resized the card under it. Within a
   *   pixel, since a pointer event's coordinates can be fractional and a mouse event's are whole.
   */
  const isResting = (event) => restingAt !== null
    && Math.abs(event.clientX - restingAt.x) <= 1 && Math.abs(event.clientY - restingAt.y) <= 1;

  /** @returns {boolean} True when `el` still carries either tooltip attribute. */
  const hasTip = (el) => el.hasAttribute(TEXT_ATTR) || el.hasAttribute(HTML_ATTR);

  /**
   * @param {Element} trigger - A tooltip trigger.
   * @returns {number} How long the pointer has to rest on it before its card opens: its `data-ps-tooltip-delay`, or
   *   the usual delay when it has none (or a value that isn't a whole number of milliseconds).
   */
  const showDelayOf = (trigger) => {
    const raw = trigger.getAttribute('data-ps-tooltip-delay');
    return raw !== null && /^\d+$/.test(raw) ? Number(raw) : SHOW_DELAY_MS;
  };

  /** @returns {boolean} True when `el` asks for an interactive card (see the header). */
  const isInteractive = (el) => el?.hasAttribute(INTERACTIVE_ATTR) ?? false;

  /** @returns {boolean} True while an interactive card is on screen, pinned or not. */
  const interactiveOpen = () => activeTrigger !== null && isInteractive(activeTrigger)
    && (tooltip?.classList.contains('ps-tooltip--visible') ?? false);

  /**
   * @param {EventTarget} target
   * @returns {boolean} Whether `target` is on an interactive trigger that a touch just landed on, whose compatibility
   *   mouse and focus events must not open its card: a tap is the trigger's, a long-press opens the card.
   */
  const touchedInteractive = (target) => Date.now() - lastTouchAt < TOUCH_MOUSE_COMPAT_MS
    && target instanceof Element && target.closest(`[${INTERACTIVE_ATTR}]`) !== null;

  /** Cancels an interactive card's pending close or swap: the pointer is back on the card or its trigger. */
  const cancelLeave = () => {
    clearTimeout(leaveTimer);
    clearTimeout(swapTimer);
    leaveTimer = null;
    swapTimer = null;
    swapTarget = null;
  };

  /**
   * Lazily creates the single shared tooltip element.
   * @returns {HTMLElement} The tooltip card.
   */
  const ensureTooltip = () => {
    if (tooltip === null) {
      tooltip = document.createElement('div');
      tooltip.id = 'ps-tooltip';
      tooltip.className = 'ps-tooltip';
      tooltip.setAttribute('role', 'tooltip');
      // A disclosure opening inside an interactive card (the compact label card's "More") changes its
      // size. `toggle` doesn't bubble, so it is caught on the way down, and passed on to the trigger for logging.
      tooltip.addEventListener('toggle', (event) => {
        if (!interactiveOpen() || !(event.target instanceof HTMLDetailsElement)) return;
        restingAt = clickedAt;
        place(tooltip, activeTrigger);
        activeTrigger.dispatchEvent(new CustomEvent('ps-tooltip:toggle', {
          detail: { details: event.target, open: event.target.open },
        }));
      }, true);
      // The disclosure's opening is animated, so the card is placed at each size on the way, not only the first.
      // jsdom has no ResizeObserver.
      if (typeof ResizeObserver !== 'undefined') {
        new ResizeObserver(() => {
          if (interactiveOpen()) place(tooltip, activeTrigger);
        }).observe(tooltip);
      }
      document.body.appendChild(tooltip);
    }
    return tooltip;
  };

  /**
   * The side a "left" or "right" placement lands on: the asked-for side if the card fits there, else the other.
   * @param {string} wanted - 'left' or 'right'.
   * @param {DOMRect} triggerRect - The trigger's bounds.
   * @param {number} cardWidth - The card's measured width.
   * @param {number} gap - The trigger-to-card gap.
   * @returns {?string} The side, or null when neither fits and the card falls back to above/below.
   */
  const sideThatFits = (wanted, triggerRect, cardWidth, gap) => {
    const fits = {
      left: triggerRect.left - gap - cardWidth >= VIEWPORT_MARGIN_PX,
      right: triggerRect.right + gap + cardWidth <= window.innerWidth - VIEWPORT_MARGIN_PX,
    };
    if (fits[wanted]) return wanted;
    const other = wanted === 'left' ? 'right' : 'left';
    return fits[other] ? other : null;
  };

  /**
   * Shows the tooltip for a trigger: fills in its text, sizes it, then places it centered above the trigger —
   * clamped into the viewport, and flipped below the trigger when the space above is too tight — or beside it when
   * the trigger asks for that and there is room. Finally aims the tail back at the trigger.
   * @param {Element} trigger - The element carrying data-ps-tooltip or data-ps-tooltip-html.
   * @param {?string} [via] - How the card is being opened (hover, focus, touch, click, keyboard, event), or null for a
   *   refresh of the card already on screen.
   */
  const show = (trigger, via = null) => {
    // The trigger can be gone by the time a delayed or repeated show runs: a tag pill clicked away inside the hover
    // delay, or replaced before its image loaded.
    if (!trigger.isConnected || !hasTip(trigger)) {
      hide('removed');
      return;
    }
    const interactive = isInteractive(trigger);
    const card = ensureTooltip();
    // A modal <dialog> or an open popover paints above every z-index on the page, so a card on <body> opens behind
    // it; follow the trigger inside instead. A closed popover isn't rendered, so any [popover] match is an open one.
    // A host with a transform (the reason pop-up's grow-in) is the card's containing block; `place` allows for that.
    const host = trigger.closest('dialog[open], [popover]') ?? document.body;
    if (card.parentElement !== host) host.appendChild(card);
    const html = trigger.getAttribute(HTML_ATTR);
    if (html !== null) card.replaceChildren(util.sanitizeHtml(html));
    else card.textContent = trigger.getAttribute(TEXT_ATTR);
    // An image still loading has no height yet, so the card measured below is short and, once the image lands,
    // grows down over its trigger; place it again at its final size.
    // An interactive card is only placed again: re-rendering it would replace a link the reader has focused.
    card.querySelectorAll('img').forEach((img) => {
      if (!img.complete) {
        img.addEventListener('load', () => {
          if (activeTrigger !== trigger) return;
          if (interactive) place(card, trigger);
          else show(trigger);
        }, { once: true });
      }
    });
    card.classList.toggle('ps-tooltip--light', trigger.getAttribute('data-ps-tooltip-theme') === 'light');
    card.classList.toggle('ps-tooltip--interactive', interactive);
    if (via !== null) {
      card.classList.remove(...VIA_CLASSES);
      card.classList.add(`ps-tooltip--via-${via}`);
    }
    heldSide = null;
    restingAt = null;
    place(card, trigger);

    card.classList.add('ps-tooltip--visible');
    // An interactive card names the parts that describe its trigger, rather than the whole card: read out in full, the
    // label card's credits and links would bury what the tag means.
    const described = interactive ? [...card.querySelectorAll('[data-ps-tooltip-describe]')] : [];
    described.forEach((el, i) => {
      el.id = `ps-tooltip-desc-${i}`;
    });
    // A card that only repeats the trigger's accessible name (an icon button's "Zoom in") would be read out twice.
    const name = (trigger.getAttribute('aria-label') ?? trigger.textContent).trim();
    if (described.length > 0) trigger.setAttribute('aria-describedby', described.map((el) => el.id).join(' '));
    else if (card.textContent.trim() !== name) trigger.setAttribute('aria-describedby', 'ps-tooltip');
    else trigger.removeAttribute('aria-describedby');
    activeTrigger = trigger;
    // A plain tooltip that becomes a card while on screen (cards arriving during a hover) is reported as opening then.
    if (shown?.trigger !== trigger || (interactive && !shown.interactive)) {
      const openedVia = via ?? (shown?.trigger === trigger ? shown.via : null) ?? 'hover';
      shown = { trigger, at: Date.now(), interactive, via: openedVia };
      if (interactive) trigger.dispatchEvent(new CustomEvent('ps-tooltip:shown', { detail: { via: openedVia } }));
    }

    // Re-run this whole placement if the text changes while the card is up: the new string is a different width, so
    // refreshing the copy alone would leave it centered and tailed for the old one. An attribute removed while the
    // card is up takes the card down with it, so a caller retiring a tooltip has nothing else to do; so does a trigger
    // hiding itself (the minimap's Map key pill).
    if (textObserver === null) {
      // Only ever watching the trigger of the card on screen: `hide` disconnects it, which drops anything pending.
      textObserver = new MutationObserver((records) => {
        if (activeTrigger.checkVisibility?.() === false) {
          hide('removed');
          return;
        }
        if (!records.some((r) => r.attributeName === TEXT_ATTR || r.attributeName === HTML_ATTR)) return;
        // Re-rendering replaces the card's children, so a pinned card being read from the keyboard would lose the
        // focused link out from under the reader. Keep the old content until they leave it.
        if (pinned && tooltip.contains(document.activeElement)) return;
        if (hasTip(activeTrigger)) show(activeTrigger);
        else hide('removed');
      });
    }
    textObserver.disconnect();
    const watched = [TEXT_ATTR, HTML_ATTR, 'class', 'hidden', 'style'];
    textObserver.observe(trigger, { attributes: true, attributeFilter: watched });
    if (removalObserver === null) {
      removalObserver = new MutationObserver(() => {
        if (activeTrigger !== null && !activeTrigger.isConnected) hide('removed');
      });
    }
    removalObserver.observe(document.body, { childList: true, subtree: true });
  };

  /**
   * Positions an already-filled card against its trigger: centered above it, clamped into the viewport, and flipped
   * below when the space above is too tight, or beside it when the trigger asks for that and there is room. Finally
   * aims the tail back at the trigger. Separate from `show` so a pinned card can follow its trigger through a scroll
   * without re-rendering, which would drop focus from its links.
   * @param {HTMLElement} card - The tooltip card, holding its final content.
   * @param {Element} trigger - The element it describes.
   */
  const place = (card, trigger) => {
    // Reset before measuring; the placement below re-adds whichever of these it needs.
    card.classList.remove('ps-tooltip--flipped', 'ps-tooltip--beside-left', 'ps-tooltip--beside-right',
      'ps-tooltip--untailed');
    // A fixed element's natural width is limited by the room to the right of its `left`, so a card measured where
    // the last one sat near the right edge comes out narrower than its text.
    card.style.left = '0px';
    card.style.top = '0px';

    const scale = uiScale();
    const gap = TRIGGER_GAP_PX * scale;
    // How far the tail has to stay in from either end of the card for its base to land on a straight run of edge.
    const tailInset = (TAIL_HALF_WIDTH_PX + CORNER_RADIUS_PX) * scale;
    const triggerRect = trigger.getBoundingClientRect();
    // A docked card goes beside the panel holding its trigger, so it never covers the panel's other rows; it still
    // lines up with, and points at, the trigger itself.
    const dock = trigger.getAttribute('data-ps-tooltip-dock');
    const dockRect = (dock && trigger.closest(dock)?.getBoundingClientRect()) || null;
    const panelRect = dockRect ?? triggerRect;
    const cardRect = card.getBoundingClientRect(); // Text is set, so this measures the final size while still hidden.
    // Where left/top 0 actually lands: the viewport's corner, unless a transformed ancestor is the containing block,
    // in which case every coordinate below has to be shifted into that ancestor's frame.
    const originX = cardRect.left;
    const originY = cardRect.top;
    const placement = trigger.getAttribute('data-ps-tooltip-placement');
    const above = panelRect.top - cardRect.height - gap;
    const below = panelRect.bottom + gap;
    const fitsAbove = above >= VIEWPORT_MARGIN_PX;
    const fitsBelow = below + cardRect.height <= window.innerHeight - VIEWPORT_MARGIN_PX;
    let side = null;
    if (placement === 'left' || placement === 'right') {
      side = sideThatFits(placement, panelRect, cardRect.width, gap);
    } else if (dockRect !== null) {
      // Anywhere but over the panel's rows. Chosen once, as the card opens, so that a card growing in place slides to
      // fit rather than jumping to another side.
      heldSide ??= (placement === 'bottom' && fitsBelow && 'below') || (fitsAbove && 'above') || (fitsBelow && 'below')
        || sideThatFits('right', panelRect, cardRect.width, gap) || 'above';
      if (heldSide === 'left' || heldSide === 'right') side = heldSide;
    }

    if (side !== null) {
      // Beside the trigger, centered on it vertically. A clamp here slides the card along the trigger's edge rather
      // than off it, so the tail keeps pointing at the trigger and just moves along the card's side.
      const beside = side === 'left' ? panelRect.left - gap - cardRect.width : panelRect.right + gap;
      // Only a card that grew on a held side can need this clamp, which moves it off the panel's edge: no tail then.
      const left = Math.max(
        VIEWPORT_MARGIN_PX,
        Math.min(beside, window.innerWidth - cardRect.width - VIEWPORT_MARGIN_PX),
      );
      if (left !== beside) card.classList.add('ps-tooltip--untailed');
      const top = Math.max(
        VIEWPORT_MARGIN_PX,
        Math.min(
          triggerRect.top + (triggerRect.height - cardRect.height) / 2,
          window.innerHeight - cardRect.height - VIEWPORT_MARGIN_PX,
        ),
      );
      card.classList.add(`ps-tooltip--beside-${side}`);
      card.style.left = `${left - originX}px`;
      card.style.top = `${top - originY}px`;
      card.style.setProperty('--ps-tooltip-tail-top', `${Math.max(
        tailInset,
        Math.min(triggerRect.top + triggerRect.height / 2 - top, cardRect.height - tailInset),
      )}px`);
    } else {
      const left = Math.max(
        VIEWPORT_MARGIN_PX,
        Math.min(
          triggerRect.left + (triggerRect.width - cardRect.width) / 2,
          window.innerWidth - cardRect.width - VIEWPORT_MARGIN_PX,
        ),
      );
      // Above by default, below when asked for or when there is no room above. "Asked for" still yields to a bottom
      // edge it would run off, so the preference orders the two sides rather than pinning the card to one.
      const goesBelow = placement === 'bottom' ? fitsBelow : !fitsAbove;
      let top = above;
      if (heldSide === null ? goesBelow : heldSide === 'below') {
        top = below;
        card.classList.add('ps-tooltip--flipped');
      }
      // Clamp vertically the same way as horizontally, because a tall card near the middle of a short viewport fits
      // on neither side and would otherwise run off the bottom with its lower rows unreachable. A card taller than
      // the viewport still overflows, but pins to the top so it is read from the beginning.
      const clampedTop = Math.max(
        VIEWPORT_MARGIN_PX,
        Math.min(top, window.innerHeight - cardRect.height - VIEWPORT_MARGIN_PX),
      );
      // A clamp moves the card off the trigger's edge, so its tail would point at empty space; drop the tail instead.
      if (clampedTop !== top) card.classList.add('ps-tooltip--untailed');
      card.style.left = `${left - originX}px`;
      card.style.top = `${clampedTop - originY}px`;

      // Aim the tail at the trigger's center, not the card's: the clamp above slides the card sideways near a
      // viewport edge, and a tail pinned to the card's middle would then point at empty space.
      card.style.setProperty('--ps-tooltip-tail-left', `${Math.max(
        tailInset,
        Math.min(triggerRect.left + triggerRect.width / 2 - left, cardRect.width - tailInset),
      )}px`);
    }
  };

  /**
   * Hides the tooltip (if visible) and cancels any pending show.
   * @param {string} [via] - Why, as an interactive card's `ps-tooltip:hidden` reports it: leave, blur, escape,
   *   outside, removed, scroll, replaced or toggle.
   */
  const hide = (via = 'leave') => {
    // unpin() takes the card's tabindex off, and Chromium blurs a focused card at that moment: the focusout would close
    // it again from inside this call, reporting `blur` instead of `via` (an Escape after Alt+Up, say).
    if (hiding) return;
    hiding = true;
    let closed;
    try {
      closed = hideNow();
    } finally {
      hiding = false;
    }
    // Reported last, with the card already down and the guard lifted, so a listener that opens (or closes) another
    // card finds a clean slate.
    if (closed?.interactive) {
      closed.trigger.dispatchEvent(new CustomEvent('ps-tooltip:hidden', {
        detail: { via, durationMs: Date.now() - closed.at },
      }));
    }
  };

  /** @returns {?object} What was on screen (`shown`), for hide() to report. */
  const hideNow = () => {
    unpin();
    cancelLeave();
    focusFromTrigger = false;
    textObserver?.disconnect();
    removalObserver?.disconnect();
    if (showTimer !== null) {
      clearTimeout(showTimer);
      showTimer = null;
    }
    if (activeTrigger !== null) {
      activeTrigger.removeAttribute('aria-describedby');
      activeTrigger = null;
    }
    tooltip?.classList.remove('ps-tooltip--visible');
    restingAt = null;
    const closed = shown;
    shown = null;
    return closed;
  };

  /**
   * Pins the active trigger's card open, so it holds still and its links can be used (see the header).
   * @param {boolean} moveFocus - True to move focus into the card, for a keyboard pin: otherwise its links sit at the
   *   end of the document, many Tab stops away from the trigger that opened them.
   */
  const pin = (moveFocus) => {
    if (activeTrigger === null || tooltip === null) return;
    pinned = true;
    tooltip.classList.add('ps-tooltip--pinned');
    tooltip.setAttribute('role', 'dialog');
    // A card that names itself (the label card's title) is the dialog's name; any other goes by its trigger's.
    const title = tooltip.querySelector('[data-ps-tooltip-title]');
    if (title !== null) {
      title.id = 'ps-tooltip-title';
      tooltip.setAttribute('aria-labelledby', title.id);
    } else {
      tooltip.setAttribute('aria-label', activeTrigger.getAttribute('aria-label') || 'Details');
    }
    tooltip.setAttribute('tabindex', '-1');
    if (activeTrigger.hasAttribute('aria-haspopup')) activeTrigger.setAttribute('aria-expanded', 'true');
    // A pinned card is a dialog of links, not a description: left as the trigger's description, a screen reader would
    // read every link out as part of the trigger's name.
    activeTrigger.removeAttribute('aria-describedby');
    if (moveFocus) {
      focusFromTrigger = true;
      tooltip.focus({ preventScroll: true });
    }
  };

  /** Returns a pinned card to an ordinary tooltip. A no-op when nothing is pinned. */
  const unpin = () => {
    if (!pinned) return;
    pinned = false;
    // First: taking tabindex off a focused card makes Chrome blur it at once, and the focusout that fires then hides
    // the card and lets go of the trigger before a later line could reach it.
    if (activeTrigger?.hasAttribute('aria-haspopup')) activeTrigger.setAttribute('aria-expanded', 'false');
    tooltip.classList.remove('ps-tooltip--pinned');
    tooltip.setAttribute('role', 'tooltip');
    tooltip.removeAttribute('aria-label');
    tooltip.removeAttribute('aria-labelledby');
    tooltip.removeAttribute('tabindex');
  };

  /**
   * Whether an event target sits on the pinned card or on the trigger that pinned it — the two places a pinned card
   * stays open through.
   * @param {EventTarget} target - The event's target.
   * @returns {boolean} True when the target is inside either.
   */
  const withinPinned = (target) => target instanceof Node
    && (tooltip?.contains(target) || activeTrigger?.contains(target));

  /**
   * Pins the pinnable trigger's card, or unpins it when it is already the pinned one.
   * @param {Element} trigger - A `[data-ps-tooltip-pinnable]` trigger.
   * @param {boolean} fromKeyboard - True when Enter/Space did this, so focus follows into the card.
   */
  const togglePin = (trigger, fromKeyboard) => {
    if (pinned && trigger === activeTrigger) {
      hide('toggle');
      return;
    }
    // Show straight away rather than through the hover delay: the click is an explicit request.
    if (trigger !== activeTrigger || !tooltip?.classList.contains('ps-tooltip--visible')) {
      hide('replaced');
      show(trigger, fromKeyboard ? 'keyboard' : 'click');
    }
    pin(fromKeyboard);
  };

  /**
   * Keeps Tab from wandering off a pinned card's ends. The card is appended at the end of `<body>`, far from its
   * trigger in document order, so Shift+Tab off its first stop would land on the page's last focusable element and Tab
   * off its last would leave the page. Both go back to the trigger instead, which keeps the card open; the next Tab
   * from there carries on through the page and closes it.
   * @param {KeyboardEvent} event - A Tab keydown with focus inside the pinned card.
   */
  const wrapTab = (event) => {
    // A closed disclosure's contents can't take focus, so they are no stop; its summary, and what is in it, are, as
    // long as no closed disclosure further out hides them in turn.
    const reachable = (el) => {
      for (let d = el.closest('details:not([open])'); d !== null; d = d.parentElement?.closest('details:not([open])')) {
        if (!d.querySelector(':scope > summary')?.contains(el)) return false;
      }
      return true;
    };
    const stops = [...tooltip.querySelectorAll('a[href], button, summary, [tabindex]:not([tabindex="-1"])')]
      .filter(reachable);
    const active = document.activeElement;
    const atStart = active === tooltip || active === stops[0];
    const atEnd = stops.length === 0 || active === stops[stops.length - 1];
    if ((event.shiftKey ? atStart : atEnd) && activeTrigger?.isConnected) {
      event.preventDefault();
      activeTrigger.focus({ preventScroll: true });
    }
  };

  /**
   * Reacts to the pointer/focus landing on `target`: starts (or keeps) the tooltip for its trigger, or hides it.
   * @param {EventTarget} target - The element the pointer or focus moved onto.
   * @param {boolean} immediate - True to skip the hover delay (keyboard focus).
   */
  const onEnter = (target, immediate) => {
    if (pinned) {
      // A pinned card ignores the pointer entirely — it is being read, and passing over another trigger on the way to
      // one of its links must not swap it out. Focus is different: focus landing somewhere else means the reader has
      // moved on, so it closes and the new target gets its own tooltip as usual.
      if (!immediate || withinPinned(target)) return;
      hide('blur');
    }
    // A card its host just closed stays shut while the pointer is still on its trigger: crossing from the button's
    // icon to its caption on the way to the pano must not bring it back.
    if (!immediate && suppressed !== null) {
      if (target instanceof Node && suppressed.contains(target)) return;
      suppressed = null;
    }
    // An interactive card holds while the pointer, or focus from a press on one of its links, is on it.
    if (interactiveOpen() && target instanceof Node && tooltip.contains(target)) {
      cancelLeave();
      return;
    }
    const trigger = target instanceof Element ? target.closest(TRIGGER_SELECTOR) : null;
    if (trigger === activeTrigger) {
      cancelLeave();
      return; // Still on the same trigger (e.g. moving between its children); leave the tooltip as is.
    }
    // The pointer leaving an interactive card's trigger may be on its way to the card, so the card waits: it closes
    // after a grace period, or gives way to another trigger only once the pointer has rested there for the usual
    // delay, rather than swapping as the pointer crosses a neighbor.
    // Either wait runs from the moment it began: crossing more elements on the way doesn't restart it.
    if (!immediate && interactiveOpen()) {
      if (trigger !== null) {
        if (swapTimer !== null && swapTarget === trigger) return;
        cancelLeave();
        swapTarget = trigger;
        swapTimer = setTimeout(() => {
          swapTimer = null;
          swapTarget = null;
          hide('leave');
          show(trigger, 'hover');
        }, SHOW_DELAY_MS);
      } else {
        if (leaveTimer !== null) return;
        cancelLeave();
        leaveTimer = setTimeout(() => {
          leaveTimer = null;
          hide('leave');
        }, LEAVE_GRACE_MS);
      }
      return;
    }
    hide(immediate ? 'blur' : 'leave');
    if (trigger !== null) {
      if (immediate) {
        show(trigger, 'focus');
      } else {
        activeTrigger = trigger;
        showTimer = setTimeout(() => {
          showTimer = null;
          show(trigger, 'hover');
        }, showDelayOf(trigger));
      }
    }
  };

  /**
   * Closes the card for Escape. Escape with focus inside the card returns focus to the trigger when that is where it
   * came from (Alt+Up, or Tab to the trigger then a press on "More"), rather than dropping it on <body>.
   */
  const dismissWithEscape = () => {
    // An interactive card only when focus came from the trigger: focus put on a tag by Escape would make the next Enter
    // toggle it. Any other pinned card always, as before interactive cards existed (a glossary term pinned by a click).
    const fromTrigger = focusFromTrigger || (pinned && !isInteractive(activeTrigger));
    const returnTo = fromTrigger && tooltip?.contains(document.activeElement) && activeTrigger?.isConnected
      ? activeTrigger
      : null;
    hide('escape');
    // Focus events fire synchronously, so this flag covers exactly the focusin that returning focus causes, which
    // would otherwise reopen the card Escape just closed.
    refocusing = true;
    try {
      returnTo?.focus({ preventScroll: true });
    } finally {
      refocusing = false;
    }
  };

  /** Drops a long-press still waiting out its delay: the finger lifted, moved, or another press began. */
  const cancelLongPress = () => {
    if (longPress === null) return;
    clearTimeout(longPress.timer);
    longPress = null;
  };

  // A tap on a touch screen fires a mouseover for compatibility, which must not open a card as a hover would: on the
  // ribbon it would cover the pano the labeler is about to tap (#6148). A long-press is how touch opens one.
  document.addEventListener('mouseover', (event) => {
    if (touchedInteractive(event.target)) return;
    // Closing a disclosure can narrow the card out from under a pointer that hasn't moved, and the browser reports that
    // as the pointer entering whatever is now beneath it. Only a move is the reader leaving.
    if (isResting(event)) return;
    restingAt = null;
    onEnter(event.target, false);
  });
  // Pointer left the page entirely; mouseover alone would miss it. A pinned card stays, since it was asked for.
  document.addEventListener('mouseleave', () => {
    suppressed = null; // Back on the page, the pointer is somewhere new.
    if (!pinned) hide('leave');
  });
  document.addEventListener('focusin', (event) => {
    if (refocusing) return;
    // The focus a tap gives a card's trigger (a tag button) is the tap's, not a request for the card; any other card
    // open goes, as it would for focus moving on.
    if (touchedInteractive(event.target)) {
      if (activeTrigger !== null && !activeTrigger.contains(event.target)) hide('blur');
      return;
    }
    onEnter(event.target, true);
  });
  // Focus moving from the trigger into its pinned card fires this first; the focusin that follows decides instead. So
  // does a press on a link in an open interactive card, which moves focus there.
  // A press on the card's text (or its "More") moves focus nowhere, and keeps the card too.
  document.addEventListener('focusout', (event) => {
    if (pinned) return;
    const pressed = pressedInCard;
    pressedInCard = false;
    if (interactiveOpen() && event.relatedTarget instanceof Node && tooltip.contains(event.relatedTarget)) {
      if (activeTrigger.contains(event.target)) focusFromTrigger = true;
      return;
    }
    if (interactiveOpen() && event.relatedTarget === null && pressed) return;
    hide('blur');
  });
  // Hide on scroll, since the fixed-position card would drift from its trigger. A pinned card follows its trigger
  // instead, and closes only once the trigger has scrolled out of view. So does a card opened by keyboard focus: Tab
  // scrolls an off-screen trigger into view, and that scroll would otherwise close the card the focus just opened.
  window.addEventListener('scroll', (event) => {
    // An over-tall card scrolls (label-card.css); its own scroll moves nothing it is placed against.
    if (event.target instanceof Node && tooltip?.contains(event.target)) return;
    if (!pinned && !activeTrigger?.contains(document.activeElement)) {
      hide('scroll');
      return;
    }
    // A chart redraw (MiniLineChart re-renders on resize) can detach the trigger while its card is pinned. A detached
    // element measures all zeros, which would read as "in view" and park the card in the viewport's corner.
    if (!activeTrigger.isConnected) {
      hide('removed');
      return;
    }
    const r = activeTrigger.getBoundingClientRect();
    if (r.bottom < 0 || r.top > window.innerHeight) hide('scroll');
    else place(tooltip, activeTrigger);
  }, true);
  // A host closing the panel or control a card belongs to (Explore's context menu, a ribbon button that was just
  // used) closes the card with it, by dispatching `ps-tooltip:hide` on any element containing the trigger.
  document.addEventListener('ps-tooltip:hide', (event) => {
    if (activeTrigger === null || !(event.target instanceof Node) || !event.target.contains(activeTrigger)) return;
    // During a swap the pointer is already on the next trigger, which is the one to keep shut.
    const closed = swapTarget !== null && event.target.contains(swapTarget) ? swapTarget : activeTrigger;
    hide('closed');
    suppressed = closed;
  });
  document.addEventListener('ps-tooltip:show', (event) => {
    if (!pinned && event.target instanceof Element && hasTip(event.target)) {
      hide('replaced');
      show(event.target, 'event');
    }
  });
  document.addEventListener('pointerdown', (event) => {
    pressedInCard = event.target instanceof Node && (tooltip?.contains(event.target) ?? false);
    lastTouchAt = event.pointerType === 'touch' ? Date.now() : -Infinity;
    if (pinned && !withinPinned(event.target)) hide('outside');
    cancelLongPress();
    longPressed = null;
    swallowClick = false;
    if (event.pointerType !== 'touch' || !(event.target instanceof Element)) return;
    // A finger resting on an interactive trigger opens its card, pinned so its links can be tapped. A tap is left to
    // the trigger: a tag pill toggles its tag, a ribbon button arms its label type.
    const trigger = event.target.closest(`[${INTERACTIVE_ATTR}]`);
    if (trigger === null || !hasTip(trigger) || tooltip?.contains(trigger)) return;
    longPress = {
      trigger,
      x: event.clientX,
      y: event.clientY,
      timer: setTimeout(() => {
        longPress = null;
        longPressed = trigger;
        swallowClick = true;
        hide('replaced');
        show(trigger, 'touch');
        pin(false);
      }, LONG_PRESS_MS),
    };
  });
  document.addEventListener('pointermove', (event) => {
    // Not a finger's move: a drag across a card's trigger must not open it.
    if (event.pointerType !== 'touch' && restingAt !== null && !isResting(event)) {
      // The mouseover for what is under the pointer has already been and gone, ignored, so this move stands in for it.
      restingAt = null;
      onEnter(event.target, false);
    }
    if (longPress === null) return;
    if (Math.hypot(event.clientX - longPress.x, event.clientY - longPress.y) > LONG_PRESS_SLOP_PX) cancelLongPress();
  });
  document.addEventListener('pointerup', (event) => {
    if (event.pointerType === 'touch') lastTouchAt = Date.now();
    cancelLongPress();
  });
  document.addEventListener('pointercancel', cancelLongPress);
  // A long-press must not also do what a tap on the trigger does. Capture, so this runs before the trigger's own
  // click listener; the browser's long-press menu (or text selection) is held off the same way.
  document.addEventListener('click', (event) => {
    if (swallowClick && event.target instanceof Node && longPressed?.contains(event.target)) {
      swallowClick = false;
      event.preventDefault();
      event.stopPropagation();
    }
  }, true);
  document.addEventListener('contextmenu', (event) => {
    if (event.target instanceof Node && (longPressed ?? longPress?.trigger)?.contains(event.target)) {
      event.preventDefault();
    }
  }, true);
  /** @param {MouseEvent} event - A click, or a middle click, which opens a link in a new tab too. */
  const reportLink = (event) => {
    const link = event.target instanceof Element ? event.target.closest('a[href]') : null;
    if (link !== null && shown?.interactive && tooltip?.contains(link)) {
      shown.trigger.dispatchEvent(new CustomEvent('ps-tooltip:link', { detail: { link } }));
    }
  };
  document.addEventListener('auxclick', (event) => {
    if (event.button === 1) reportLink(event);
  });
  document.addEventListener('click', (event) => {
    reportLink(event);
    // Before the `toggle` this click may cause. `detail` is 0 for a click the keyboard made.
    if (event.target instanceof Node && tooltip?.contains(event.target)) {
      clickedAt = event.detail > 0 ? { x: event.clientX, y: event.clientY } : null;
    }
    const trigger = event.target instanceof Element ? event.target.closest('[data-ps-tooltip-pinnable]') : null;
    // `detail` is 0 for a click no pointer made: a screen reader in browse mode turns Enter on a role="button" into
    // one of these instead of a keydown, and that user needs focus moved into the card as much as a keyboard user.
    if (trigger !== null && !tooltip?.contains(trigger)) togglePin(trigger, event.detail === 0);
  });
  // An interactive card's keys, taken on the way down so the page never sees them: Escape closes only the card, and
  // Alt+Up (which Explore's shortcuts leave to the browser) moves focus into it.
  window.addEventListener('keydown', (event) => {
    pressedInCard = false;
    // An Escape held down repeats until its keyup, which is still the card's.
    if (event.key === 'Escape' && event.repeat && swallowEscapeKeyup) {
      event.stopImmediatePropagation();
      return;
    }
    swallowEscapeKeyup = false;
    if (!interactiveOpen()) return;
    if (event.key === 'Escape') {
      event.stopImmediatePropagation();
      swallowEscapeKeyup = true;
      dismissWithEscape();
    } else if (event.key === 'ArrowUp' && event.altKey && activeTrigger.contains(document.activeElement)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      // Pinned already when Tab has wrapped back to the trigger: then only focus goes back in.
      if (pinned) tooltip.focus({ preventScroll: true });
      else pin(true);
    }
  }, true);
  window.addEventListener('keyup', (event) => {
    if (event.key === 'Escape' && swallowEscapeKeyup) {
      swallowEscapeKeyup = false;
      event.stopImmediatePropagation();
    }
  }, true);
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      dismissWithEscape();
      return;
    }
    if (event.key === 'Tab' && pinned && tooltip.contains(document.activeElement)) {
      wrapTab(event);
      return;
    }
    if ((event.key === 'Enter' || event.key === ' ') && event.target instanceof Element
      && event.target.matches('[data-ps-tooltip-pinnable]')
      // A held key would toggle the card every repeat; a modified or already-handled key belongs to someone else.
      && !event.repeat && !event.defaultPrevented && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault(); // Space would otherwise scroll the page out from under the card it just pinned.
      togglePin(event.target, true);
    }
  });
})();
