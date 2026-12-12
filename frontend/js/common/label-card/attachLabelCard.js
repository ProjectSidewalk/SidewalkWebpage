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
 */

import { labelCardHtml } from './labelCardHtml.js';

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
 * @param {?LogRow} [options.log] - Writes one log row.
 */
export function attachLabelCard(trigger, card, { keyChar = null, placement = null, dock = null, log = null } = {}) {
  trigger.setAttribute('data-ps-tooltip-html', labelCardHtml(card, { keyChar }));
  trigger.setAttribute('data-ps-tooltip-interactive', '');
  if (placement) trigger.setAttribute('data-ps-tooltip-placement', placement);
  if (dock) trigger.setAttribute('data-ps-tooltip-dock', dock);
  if (!log) return;

  const notes = card.kind === 'tag'
    ? { kind: 'tag', labelType: card.label_type, tag: card.tag }
    : { kind: 'labelType', labelType: card.label_type };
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
}
