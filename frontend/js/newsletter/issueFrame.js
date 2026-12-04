/**
 * Makes a newsletter issue's frame read as part of the page: as tall as the issue, so only the page scrolls, and
 * with its links leaving the frame.
 *
 * The issue is HTML from outside the app, in a sandboxed frame that can run no script, so both jobs are done from
 * out here. The frame shares our origin (see NewsletterController.FrameSandbox), which is what lets this read it.
 */

/**
 * Sizes the frame to the issue inside it and points the issue's links at the whole tab. Runs again when the frame
 * loads and when the window is resized, since the issue's text wraps differently at each width.
 *
 * @param {HTMLIFrameElement} frame - The frame showing an issue.
 * @returns {void}
 */
export function fitIssueFrame(frame) {
  const fit = () => {
    const issue = frame.contentDocument;
    // Nothing readable yet, or ever (a browser that refused the frame): the stylesheet's height stays.
    if (!issue?.documentElement) return;

    // A link with no target would load inside the frame, where most sites refuse to be shown. A link to a spot in
    // the issue itself is left alone, or it would open the bare issue in place of the page.
    const links = /** @type {NodeListOf<HTMLAnchorElement>} */ (
      issue.querySelectorAll('a[href]:not([target]):not([href^="#"])'));
    for (const link of links) link.target = '_top';

    // The issue's own height, which doesn't depend on the frame's. Shrinking the frame to measure it would shorten
    // the page for a moment, and the browser would move a reader who had scrolled down back up.
    const height = Math.max(issue.documentElement.getBoundingClientRect().height, issue.body?.scrollHeight ?? 0);
    frame.style.height = `${Math.ceil(height)}px`;
  };

  frame.addEventListener('load', fit);
  window.addEventListener('resize', fit);
  fit();
}
