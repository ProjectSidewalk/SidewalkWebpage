/**
 * The "i" beside each of the Label Map's two progress measures (#6150): "Explored" and "On current imagery", on the
 * card's bars and on the sidebar's "Show progress for" options. Each measure has one explanation, so it is explained
 * the same way wherever it is met, and each says how it differs from the other: a street explored on imagery since
 * replaced counts as explored but not as on current imagery.
 *
 * It is `views/common/term`'s markup drawn as `.info-button`'s "i": a `psTooltip` trigger that pins. Hovering or
 * focusing it shows the explanation, and a click, a tap, Enter or Space keeps it open until Escape, a second press
 * or a press elsewhere. A `role="button"` span, not a `<button>`, because psTooltip's pinning needs a trigger with
 * no click action of its own to fight with.
 */

import i18next from 'i18next';
import '../../css/components/info-button.css';

/** @typedef {import('./regionProgress.js').RegionMeasure} RegionMeasure */

/**
 * @param {RegionMeasure} measure - Which measure it explains.
 * @param {object} [options]
 * @param {'top'|'bottom'|'left'|'right'} [options.placement] - Where psTooltip should put the explanation, for a
 *     button with something above it that must stay readable. Above the button when left out.
 * @returns {HTMLElement} A new info button. Its name is short ("About current imagery"); psTooltip ties the
 *     explanation to it as its description while showing, and keeps `aria-expanded` in step with the pin.
 */
export function measureInfo(measure, { placement } = {}) {
  const button = document.createElement('span');
  button.className = 'info-button';
  button.setAttribute('role', 'button');
  button.tabIndex = 0;
  button.setAttribute('aria-haspopup', 'dialog');
  button.setAttribute('aria-expanded', 'false');
  button.setAttribute('aria-label', i18next.t(`labelmap:progress-${measure}-info-name`));
  button.setAttribute('data-ps-tooltip', i18next.t(`labelmap:progress-${measure}-info`));
  button.setAttribute('data-ps-tooltip-pinnable', '');
  if (placement) button.setAttribute('data-ps-tooltip-placement', placement);
  const glyph = document.createElement('span');
  glyph.setAttribute('aria-hidden', 'true');
  glyph.textContent = 'i';
  button.append(glyph);
  return button;
}

/**
 * @returns {boolean} Whether a psTooltip card is on screen. Escape then belongs to it (WCAG 1.4.13), and whatever
 *     else listens for Escape should let that press go by.
 */
export function tooltipShowing() {
  return Boolean(document.querySelector('.ps-tooltip--visible'));
}
