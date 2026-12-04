/**
 * Tests for the newsletter archive's frame fitting (frontend/js/newsletter/issueFrame.js): the frame showing an issue
 * takes the issue's height, and the issue's links leave the frame (#6083). The issue can run no script of its own, so
 * this module is the only thing keeping the frame from looking, and behaving, like a box inside the page.
 */

import { loadModules } from './loader.js';

let fitIssueFrame;

beforeEach(async () => {
  ({ fitIssueFrame } = await loadModules('frontend/js/newsletter/issueFrame.js'));
});

/**
 * A frame in the page holding a small issue, whose layout height is whatever `height.value` says at the time.
 *
 * @param {string} [issueHtml] - The issue's body.
 * @returns {{frame: HTMLIFrameElement, height: {value: number}}}
 */
function frameWithIssue(issueHtml = '<p>News</p>') {
  document.body.innerHTML = '<iframe class="newsletter-frame"></iframe>';
  const frame = /** @type {HTMLIFrameElement} */ (document.querySelector('iframe'));
  frame.contentDocument.body.innerHTML = issueHtml;
  // jsdom lays nothing out, so the height a browser would report is supplied here.
  const height = { value: 1200 };
  Object.defineProperty(frame.contentDocument.documentElement, 'scrollHeight', {
    configurable: true, get: () => height.value,
  });
  return { frame, height };
}

describe('fitIssueFrame', () => {
  it('makes the frame as tall as the issue inside it', () => {
    const { frame } = frameWithIssue();
    fitIssueFrame(frame);
    expect(frame.style.height).toBe('1200px');
  });

  it('rounds a fractional height up, so no sliver is left to scroll', () => {
    const { frame } = frameWithIssue();
    frame.contentDocument.documentElement.getBoundingClientRect = () => /** @type {DOMRect} */ ({ height: 1200.4 });
    fitIssueFrame(frame);
    expect(frame.style.height).toBe('1201px');
  });

  it('fits again when the frame loads and when the window is resized, shrinking as well as growing', () => {
    const { frame, height } = frameWithIssue();
    fitIssueFrame(frame);

    height.value = 2400;
    frame.dispatchEvent(new Event('load'));
    expect(frame.style.height).toBe('2400px');

    height.value = 900;
    window.dispatchEvent(new Event('resize'));
    expect(frame.style.height).toBe('900px');
  });

  it('goes back to the stylesheet\'s height before measuring, so a grown frame can shrink', () => {
    const { frame } = frameWithIssue();
    frame.style.height = '5000px';
    const heightsWhenMeasured = [];
    Object.defineProperty(frame.contentDocument.documentElement, 'scrollHeight', {
      get: () => { heightsWhenMeasured.push(frame.style.height); return 1200; },
    });
    fitIssueFrame(frame);
    expect(heightsWhenMeasured).toEqual(['']);
  });

  it('points the issue\'s links at the whole tab, leaving alone one that already says where it opens', () => {
    const { frame } = frameWithIssue(`
      <a id="plain" href="https://projectsidewalk.org/about">About</a>
      <a id="mail" href="mailto:sidewalk@cs.uw.edu">Write to us</a>
      <a id="new-tab" href="https://example.org" target="_blank">Elsewhere</a>
      <a id="anchor-only">Not a link</a>`);
    fitIssueFrame(frame);

    const target = (id) => frame.contentDocument.getElementById(id).getAttribute('target');
    expect(target('plain')).toBe('_top');
    expect(target('mail')).toBe('_top');
    expect(target('new-tab')).toBe('_blank');
    expect(target('anchor-only')).toBeNull();
  });

  it('leaves the frame at its stylesheet height when it can\'t be read', () => {
    const { frame } = frameWithIssue();
    Object.defineProperty(frame, 'contentDocument', { get: () => null });
    fitIssueFrame(frame);
    expect(frame.style.height).toBe('');
  });
});
