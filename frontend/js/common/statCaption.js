/**
 * The client half of the server's statAiShare partial (#6092). On a page whose numbers arrive by JS, the partial
 * renders AI's share of a total hidden, and this fills it in.
 */

/**
 * @param {number} [total] - A count of everyone's work.
 * @param {number} [ai] - The part of it done by AI accounts.
 * @returns {number} The part done by people: the number a stat shows big.
 */
export function peopleCount(total, ai) {
  return (total ?? 0) - (ai ?? 0);
}

/**
 * Shortens a count for a tight caption: "123K" for 123,421. The server's `CompactCount` writes the same thing for
 * the captions it fills in.
 *
 * @param {number} count - A count, zero or more.
 * @param {string} [lang] - The language to write it in; the page's own by default.
 * @returns {string} The shortened count.
 */
export function compactCount(count, lang = document.documentElement.lang || undefined) {
  // Always grouped: the server writes 2,907 with its separator, where a browser's compact format would drop it.
  return new Intl.NumberFormat(lang, { notation: 'compact', useGrouping: true }).format(count);
}

/**
 * Shows AI's share of each total under `root`. One whose count is zero stays hidden, so a city with no AI work
 * reads as it always has.
 *
 * @param {ParentNode} root - Where to look for them.
 * @param {Record<string, number | undefined>} aiCounts - AI's count for each, keyed by its `data-ai-stat`.
 */
export function showAiCaptions(root, aiCounts) {
  root.querySelectorAll('[data-ai-stat]').forEach((el) => {
    const share = /** @type {HTMLElement} */ (el);
    const count = aiCounts[share.dataset.aiStat] ?? 0;
    share.hidden = count <= 0;
    share.querySelector('[data-ai-count]').textContent = compactCount(count);
  });
}
