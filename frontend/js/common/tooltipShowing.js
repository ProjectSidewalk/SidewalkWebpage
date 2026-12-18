/**
 * Whether a psTooltip card is on screen, for any listener that also answers Escape. The card takes that press
 * (WCAG 1.4.13), so the listener should let it go by. It lives apart from psTooltip.js, which every page loads as a
 * script with no exports, and from any one page's code, since the Label Map and AccessScore both ask.
 *
 * @example
 * panel.addEventListener('keydown', (e) => {
 *   if (e.key !== 'Escape' || tooltipShowing()) return;
 *   close();
 * });
 */

/**
 * @returns {boolean} Whether a psTooltip card is showing, anywhere on the page.
 */
export function tooltipShowing() {
  return Boolean(document.querySelector('.ps-tooltip--visible'));
}
