/**
 * Whether a psTooltip card is on screen, for any listener that also answers Escape. The card takes that press
 * (WCAG 1.4.13), so the listener should let it go by. It lives apart from psTooltip.js, which every page loads as a
 * script with no exports, and from any one page's code, since the Label Map and AccessScore both ask.
 *
 * Ask before psTooltip's own `keydown` listener on the document has run, since it hides the card on Escape: from a
 * listener on an element (the event reaches it on the way up, before the document), or from a capture-phase
 * listener on the document that stores the answer for a later one (`MapSidebarDrawer`, `LabelMapViews`). A
 * bubble-phase listener on the document or window always gets false.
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
