/**
 * Makes a label card the hover of a control (#6125): the card goes into the control's psTooltip attributes as an
 * interactive card, and its open, close and link-click events become LabelCard_* log rows
 * (`docs/logged-events.md`).
 *
 * @example
 * attachLabelCard(tagButton, labelCards.tagCard('CurbRamp', 'narrow'), {
 *   keyChar: 'A', placement: 'right', dock: '#context-menu-holder',
 *   log: (action, notes) => tracker.push(action, notes, label),
 * });
 * // A label-type button: the compact card, after a longer rest, since the pointer mostly passes over it to click.
 * attachLabelCard(ribbonButton, labelCards.labelTypeCard('CurbRamp'), { size: 'compact', delayMs: 700, log });
 */

import { labelCardHtml } from './labelCardHtml.js';

/** The notes that say which card a row is about. */
const LabelCardNotes = {
  /**
   * @param {import('./labelCardHtml.js').LabelCard} card
   * @returns {object} `kind` (tag, reason or labelType), `labelType`, and the tag or reason.
   */
  of(card) {
    if (card.kind === 'tag') return { kind: 'tag', labelType: card.label_type, tag: card.tag };
    if (card.kind === 'validation_reason') {
      return { kind: 'reason', labelType: card.label_type, reason: card.validation_reason };
    }
    return { kind: 'labelType', labelType: card.label_type };
  },
};

/** @callback LogRow
 * @param {string} action - E.g. `LabelCard_Open`.
 * @param {object} notes - Becomes the row's `k:v` note.
 * @returns {void}
 */

/**
 * @param {HTMLElement} trigger - The control whose hover the card becomes.
 * @param {import('./labelCardHtml.js').LabelCard} card - A card from LabelCardStore.
 * @param {object} [options]
 * @param {?string} [options.keyChar] - The shortcut key that does what the control does, shown in the card's header.
 * @param {?string} [options.placement] - psTooltip's `data-ps-tooltip-placement`.
 * @param {?string} [options.dock] - psTooltip's `data-ps-tooltip-dock`: the panel to sit beside.
 * @param {'full'|'compact'} [options.size] - Which card (see labelCardHtml); logged as the rows' `size`.
 * @param {?number} [options.delayMs] - psTooltip's `data-ps-tooltip-delay`: how long the pointer rests before the
 *   card opens, for a control the usual hover delay opens it on too readily.
 * @param {?LogRow} [options.log] - Writes one log row.
 * @param {object} [options.notes] - More notes for every row, e.g. the tag's `tagId`.
 */
export function attachLabelCard(trigger, card, {
  keyChar = null, placement = null, dock = null, size = 'full', delayMs = null, log = null, notes: extraNotes = {},
} = {}) {
  trigger.setAttribute('data-ps-tooltip-html', labelCardHtml(card, { keyChar, size }));
  trigger.setAttribute('data-ps-tooltip-interactive', '');
  if (placement) trigger.setAttribute('data-ps-tooltip-placement', placement);
  if (dock) trigger.setAttribute('data-ps-tooltip-dock', dock);
  if (delayMs !== null) trigger.setAttribute('data-ps-tooltip-delay', String(delayMs));
  if (!log) return;

  const notes = {
    ...LabelCardNotes.of(card),
    size,
    ...extraNotes,
  };
  /**
   * @param {(detail: any) => void} handler - Takes the event's detail.
   * @returns {(e: Event) => void} The listener.
   */
  const withDetail = (handler) => (e) => handler(/** @type {CustomEvent} */ (e).detail);
  trigger.addEventListener('ps-tooltip:shown', withDetail(({ via }) => log('LabelCard_Open', { ...notes, via })));
  trigger.addEventListener('ps-tooltip:hidden', withDetail(({ via, durationMs }) => log('LabelCard_Close', {
    ...notes, via, durationMs,
  })));
  trigger.addEventListener('ps-tooltip:link', withDetail(({ link }) => log('LabelCard_LinkClick', {
    ...notes, link: link.dataset.labelCardLink,
  })));
  // Opening a compact card's "Rule and examples" is the reader asking for the full card: worth a row, since it says
  // whether the compact card is enough. Closing it again says nothing new, so it gets none.
  trigger.addEventListener('ps-tooltip:toggle', withDetail(({ details, open }) => {
    if (open && details.classList.contains('ps-label-card__more')) log('LabelCard_Expand', notes);
  }));
}
