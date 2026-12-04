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
    const page = frame.contentDocument?.documentElement;
    // Nothing readable yet, or ever (a browser that refused the frame): the stylesheet's height stays.
    if (!page) return;

    // A link with no target would load inside the frame, where most sites refuse to be shown.
    const links = /** @type {NodeListOf<HTMLAnchorElement>} */ (page.querySelectorAll('a[href]:not([target])'));
    for (const link of links) link.target = '_top';

    // Back to the stylesheet's height first: it is the least the frame should be, and without the reset a frame
    // that had grown could never shrink again. The picture loads are done by now, since `load` waits for them.
    frame.style.height = '';
    const height = Math.max(page.scrollHeight, page.getBoundingClientRect().height);
    frame.style.height = `${Math.ceil(height)}px`;
  };

  frame.addEventListener('load', fit);
  window.addEventListener('resize', fit);
  fit();
}
